// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds real SVN repositories before the service runs.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkingCopyService from "./WorkingCopyService.ts";

const svn = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("svn", args, { cwd, encoding: "utf8" });
const hasSvn = ["svn", "svnadmin"].every(
  (tool) => NodeChildProcess.spawnSync(tool, ["--version", "-q"]).status === 0,
);

const layerTextGeneration = Layer.succeed(
  TextGeneration.TextGeneration,
  TextGenerationOperations.fromRunner("Test", (request) =>
    Effect.fail(
      new TextGenerationError({ operation: request.operation, detail: "Branches need no text." }),
    ),
  ),
);

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-working-copy-git-" })),
);
const layer = WorkingCopyService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsProcess.layer,
      layerGit,
      Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
      ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ProviderRegistry.layerEmpty,
      layerTextGeneration,
      ServerSettings.layerTest(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-svn-branches-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A repository with trunk, `release`, `team/feature#1`, and a checkout of a folder of trunk. */
const makeRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-svn-branches-" }),
  );
  const write = (file: string, text: string) =>
    fileSystem.writeFileString(path.join(root, file), text);
  NodeChildProcess.execFileSync("svnadmin", ["create", path.join(root, "repo")]);
  const url = `file:///${path.join(root, "repo").replaceAll("\\", "/").replace(/^\//, "")}`;
  svn(root, "mkdir", "-m", "init", ...["trunk", "branches", "tags"].map((n) => `${url}/${n}`));
  svn(root, "mkdir", "-m", "game", `${url}/trunk/game`, `${url}/branches/team`);
  svn(root, "checkout", `${url}/trunk/game`, "wc");
  yield* write("wc/a.txt", "one\ntwo\n");
  yield* write("wc/b.txt", "b\n");
  svn(path.join(root, "wc"), "add", "a.txt", "b.txt");
  svn(path.join(root, "wc"), "commit", "-m", "files");
  svn(root, "copy", "-m", "release", `${url}/trunk`, `${url}/branches/release`);
  svn(root, "copy", "-m", "feature", `${url}/trunk`, `${url}/branches/team/feature%231`);
  svn(root, "checkout", `${url}/branches/release/game`, "release");
  yield* write("release/a.txt", "one\nrelease\n");
  svn(path.join(root, "release"), "commit", "-m", "work on release");
  return { cwd: path.join(root, "wc"), url, write };
});

it.layer(layer)("WorkingCopyBranches", (it) => {
  it.effect.skipIf(!hasSvn)("lists the branches and moves the checkout between them", () =>
    Effect.gen(function* () {
      const { cwd, write } = yield* makeRepository;
      const service = yield* WorkingCopyService.WorkingCopyService;
      const names = Effect.map(service.listRefs({ cwd }), (result) =>
        result?.refs.map((ref) => `${ref.name}${ref.current ? "*" : ""}`),
      );
      assert.deepEqual(yield* names, ["trunk*", "release", "team/feature#1"]);

      // Kept: the other branch has the same file.
      yield* write("wc/b.txt", "mine\n");
      yield* service.switchBranch({ cwd, name: "team/feature#1" });
      assert.deepEqual(yield* service.currentBranch(cwd), {
        name: "team/feature#1",
        isDefault: false,
      });
      assert.match(svn(cwd, "status"), /^M +b\.txt/m);

      // Refused, and nothing moved: the other branch changed it too.
      yield* write("wc/a.txt", "one\nmine\n");
      const refused = yield* Effect.flip(service.switchBranch({ cwd, name: "release" }));
      assert.include(refused.message, "a.txt");
      assert.notInclude(refused.message, "b.txt");
      assert.equal((yield* service.currentBranch(cwd))?.name, "team/feature#1");
      svn(cwd, "revert", "a.txt");
      yield* service.switchBranch({ cwd, name: "release" });
      assert.include(svn(cwd, "info", "--show-item", "relative-url"), "^/branches/release/game");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("creates a branch from what the working copy has", () =>
    Effect.gen(function* () {
      const { cwd, url, write } = yield* makeRepository;
      const service = yield* WorkingCopyService.WorkingCopyService;
      yield* write("wc/b.txt", "mine\n");
      yield* service.createBranch({ cwd, name: "team/new", andSwitch: true });
      assert.equal((yield* service.currentBranch(cwd))?.name, "team/new");
      assert.match(svn(cwd, "status"), /^M +b\.txt/m);
      assert.equal(svn(cwd, "cat", `${url}/branches/team/new/game/b.txt`).trim(), "b");
      assert.include(
        (yield* service.listRefs({ cwd, query: "new" }))?.refs.map((ref) => ref.name) ?? [],
        "team/new",
      );
      // svn itself would copy into the folder that exists.
      for (const name of ["release", "team", "release/inside", "trunk", "../out"]) {
        yield* Effect.flip(service.createBranch({ cwd, name, andSwitch: false }));
      }
      assert.equal(svn(cwd, "list", `${url}/branches/release`).trim(), "game/");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("compares a branch with trunk, committed or not", () =>
    Effect.gen(function* () {
      const { cwd, url, write } = yield* makeRepository;
      const fileSystem = yield* FileSystem.FileSystem;
      const service = yield* WorkingCopyService.WorkingCopyService;
      yield* service.switchBranch({ cwd, name: "release" });
      yield* write("wc/new.txt", "new\n");
      const review = (metadataOnly: boolean) =>
        service
          .getReviewSources({ cwd, sourceKind: "branch-range", metadataOnly })
          .pipe(Effect.map((sources) => sources?.[0]));
      const summary = Effect.map(review(true), (source) =>
        source?.files?.map((file) => `${file.changeType} ${file.path}`).sort(),
      );
      assert.deepEqual(yield* summary, ["change a.txt", "new new.txt"]);
      // svn alone gives up at a file deleted by hand.
      yield* fileSystem.remove(`${cwd}/b.txt`);
      yield* write("wc/a.txt", "one\nlocal\n");
      assert.deepEqual(yield* summary, ["change a.txt", "deleted b.txt", "new new.txt"]);
      const source = yield* review(false);
      assert.equal(source?.baseRef, "trunk");
      assert.include(source?.diff, "-two\n+local\n");

      const { commits } = (yield* service.getReviewCommits(cwd))!;
      assert.deepEqual(
        commits.map((commit) => commit.subject),
        ["work on release"],
      );
      const contents = yield* service.getReviewFileContents({
        cwd,
        sourceKind: "branch-range",
        baseRef: "trunk",
        headRef: "release",
        changeType: "change",
        oldPath: "a.txt",
        newPath: "a.txt",
      } as never);
      assert.deepEqual(contents, { oldContents: "one\ntwo\n", newContents: "one\nlocal\n" });
      // Once trunk is merged in, what came from it is no change of the branch.
      svn(cwd, "revert", "a.txt", "b.txt");
      svn(cwd, "copy", "-m", "extra", `${url}/trunk/game/b.txt`, `${url}/trunk/game/c.txt`);
      assert.deepEqual(yield* summary, ["change a.txt", "new new.txt"]);
      svn(cwd, "merge", `${url}/trunk/game`, ".");
      assert.deepEqual(yield* summary, ["change a.txt", "new new.txt"]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("draws what a merge brought in beside the folder's own line", () =>
    Effect.gen(function* () {
      const { cwd, url, write } = yield* makeRepository;
      const service = yield* WorkingCopyService.WorkingCopyService;
      const lines = (limit: number) =>
        service
          .getLog({ cwd, limit })
          .pipe(
            Effect.map(({ revisions }) =>
              revisions.map(({ message, id, parents }) => `${id} ${message}: ${parents.join(" ")}`),
            ),
          );
      yield* write("wc/b.txt", "trunk\n");
      svn(cwd, "commit", "-m", "trunk goes on");
      svn(cwd, "update");
      svn(cwd, "merge", `${url}/branches/release/game`, ".");
      svn(cwd, "commit", "-m", "merge release");
      svn(cwd, "update");
      const all = [
        "r8 merge release: r7 r6",
        "r7 trunk goes on: r3",
        "r6 work on release: r4",
        "r4 release: r3",
        "r3 files: r2",
        "r2 game: ",
      ];
      assert.deepEqual(yield* lines(10), all);
      assert.deepEqual(yield* lines(1), ["r8 merge release: r0 r6"]);
      const files = yield* service.getRevisionFiles({ cwd, revision: "r6" });
      assert.deepEqual(
        files.files.map((file) => file.path),
        ["/branches/release/game/a.txt"],
      );

      // svn's own nesting breaks on a branch that was brought up to date in between.
      svn(cwd, "switch", `${url}/branches/release/game`);
      svn(cwd, "merge", `${url}/trunk/game`, ".");
      svn(cwd, "commit", "-m", "sync");
      yield* write("wc/a.txt", "one\nrelease 2\n");
      svn(cwd, "commit", "-m", "more work");
      svn(cwd, "switch", `${url}/trunk/game`);
      svn(cwd, "merge", `${url}/branches/release/game`, ".");
      svn(cwd, "commit", "-m", "merge again");
      svn(cwd, "update");
      all.unshift("r11 merge again: r8 r10", "r10 more work: r9", "r9 sync: r6");
      assert.deepEqual(yield* lines(10), all);

      // One revision picked from a branch does not tell where the branch began.
      svn(
        cwd,
        "copy",
        "-m",
        "extra",
        `${url}/trunk/game/b.txt`,
        `${url}/branches/team/feature%231/game/x`,
      );
      svn(
        cwd,
        "copy",
        "-m",
        "picked",
        `${url}/trunk/game/b.txt`,
        `${url}/branches/team/feature%231/game/y`,
      );
      svn(cwd, "merge", "-c", "13", `${url}/branches/team/feature%231/game`, ".");
      svn(cwd, "commit", "-m", "pick");
      svn(cwd, "update");
      assert.deepEqual(yield* lines(10), ["r14 pick: r11 r13", "r13 picked: ", ...all]);
    }).pipe(Effect.scoped),
  );
});
