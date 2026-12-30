// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds real SVN repositories before the service runs.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import { removeSvnCheckpoints } from "./WorkingCopyCheckpoints.ts";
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
      new TextGenerationError({
        operation: request.operation,
        detail: "Checkpoints need no text.",
      }),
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
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-svn-checkpoints-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const ref = (ordinal: number) =>
  CheckpointRef.make(`${CHECKPOINT_REFS_PREFIX}/scope/ordinal/${ordinal}`);

/** A checkout with one commit, a second one for a colleague, and turns to capture. */
const makeCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* WorkingCopyService.WorkingCopyService;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-svn-checkpoints-" }),
  );
  NodeChildProcess.execFileSync("svnadmin", ["create", path.join(root, "repo")]);
  const url = `file:///${path.join(root, "repo").replaceAll("\\", "/").replace(/^\//, "")}`;
  const cwd = path.join(root, "wc");
  const colleague = path.join(root, "colleague");
  const write = (file: string, text: string) =>
    fileSystem.writeFileString(path.join(cwd, file), text);
  svn(root, "checkout", url, "wc");
  yield* fileSystem.makeDirectory(path.join(cwd, "old"));
  for (const name of ["a.txt", "b.txt", "mine.txt", "theirs.txt", "old/x.txt", "old/y.txt"]) {
    yield* write(name, `${name}\nend\n`);
  }
  svn(cwd, "add", "a.txt", "b.txt", "mine.txt", "theirs.txt", "old");
  svn(cwd, "commit", "-m", "files");
  svn(cwd, "update");
  svn(root, "checkout", url, "colleague");
  const checkpoints = yield* service.checkpoints(cwd);
  if (checkpoints === null) return yield* Effect.die("not an SVN folder");
  let turns = 0;
  yield* checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(0) });
  const compare = (from: number, to: number, format: "patch" | "numstat" = "numstat") =>
    checkpoints
      .diffCheckpoints({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(to),
        ignoreWhitespace: false,
        format,
      })
      .pipe(Effect.map((text) => text.replaceAll("\0", "\n").replaceAll("\t", " ").trim()));
  /** Ends a turn and says what it changed. */
  const endTurnAfter = Effect.fnUntraced(function* (...outputs: ReadonlyArray<string>) {
    turns += 1;
    yield* checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: ref(turns),
      previousCheckpointRef: ref(turns - 1),
      commandOutputs: Effect.succeed(outputs),
    });
    return yield* compare(turns - 1, turns);
  });
  const endTurn = Effect.suspend(() => endTurnAfter());
  return { cwd, colleague, write, fileSystem, path, compare, endTurn, endTurnAfter };
});

it.layer(layer)("SVN checkpoints", (it) => {
  it.effect.skipIf(!hasSvn)("tells each turn's edits from those made before it", () =>
    Effect.gen(function* () {
      const { cwd, write, fileSystem, path, compare, endTurn } = yield* makeCheckout;
      yield* write("a.txt", "a.txt\nfirst\nend\n");
      yield* write("new.txt", "one\n");
      yield* write("same.txt", "one\n");
      assert.strictEqual(yield* endTurn, "1 0 a.txt\n1 0 new.txt\n1 0 same.txt");

      yield* write("a.txt", "a.txt\nfirst\nsecond\nend\n");
      yield* fileSystem.remove(path.join(cwd, "new.txt"));
      yield* fileSystem.remove(path.join(cwd, "same.txt"));
      yield* fileSystem.remove(path.join(cwd, "old"), { recursive: true });
      assert.strictEqual(
        yield* endTurn,
        "1 0 a.txt\n0 1 new.txt\n0 2 old/x.txt\n0 2 old/y.txt\n0 1 same.txt",
      );
      assert.strictEqual(yield* endTurn, "");

      svn(cwd, "revert", "a.txt");
      assert.strictEqual(yield* endTurn, "0 2 a.txt");
      assert.strictEqual(yield* compare(0, 4), "0 2 old/x.txt\n0 2 old/y.txt");
      assert.include(yield* compare(0, 1, "patch"), "@@ -1,2 +1,3 @@\n a.txt\n+first\n end");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("keeps what a turn committed and leaves out what it updated", () =>
    Effect.gen(function* () {
      const { cwd, colleague, write, fileSystem, path, endTurn } = yield* makeCheckout;
      yield* fileSystem.writeFileString(path.join(colleague, "theirs.txt"), "changed\n");
      svn(colleague, "commit", "-m", "theirs");
      svn(cwd, "update");
      yield* write("b.txt", "b.txt\nuncommitted\nend\n");
      yield* write("mine.txt", "mine.txt\ncommitted\nend\n");
      svn(cwd, "commit", "-m", "mine", "mine.txt");
      assert.strictEqual(yield* endTurn, "1 0 b.txt\n1 0 mine.txt");

      svn(cwd, "commit", "-m", "rest");
      assert.strictEqual(yield* endTurn, "");

      yield* fileSystem.writeFileString(path.join(colleague, "a.txt"), "changed\n");
      svn(colleague, "commit", "-m", "theirs again");
      svn(cwd, "update");
      assert.strictEqual(yield* endTurn, "");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("finds an agent's commits after an update and in externals", () =>
    Effect.gen(function* () {
      const { cwd, colleague, write, fileSystem, path, endTurnAfter } = yield* makeCheckout;
      const outside = `${svn(cwd, "info", "--show-item", "repos-root-url").trim()}/old`;
      svn(cwd, "copy", "-m", "plugin", outside, outside.replace(/old$/, "plug%20in"));
      svn(cwd, "propset", "svn:externals", '"^/plug in" "Our plugin"', "old");
      svn(cwd, "commit", "-m", "external");
      svn(cwd, "update");
      assert.strictEqual(yield* endTurnAfter(), "");

      yield* fileSystem.writeFileString(path.join(colleague, "theirs.txt"), "changed\n");
      const theirs = svn(colleague, "commit", "-m", "theirs");
      yield* write("mine.txt", "mine.txt\ncommitted\nend\n");
      yield* write("città 100%.txt", "new\n");
      svn(cwd, "add", "città 100%.txt");
      svn(cwd, "rm", "b.txt");
      const mine = svn(cwd, "commit", "-m", "mine");
      yield* write("old/Our plugin/x.txt", "old/x.txt\nplugin\nend\n");
      yield* write("a.txt", "a.txt\nuncommitted\nend\n");
      const service = yield* WorkingCopyService.WorkingCopyService;
      const counts = yield* service.getLineCounts({ cwd });
      assert.sameDeepMembers(
        [...counts.files],
        ["a.txt", "old/Our plugin/x.txt"].map((name) => ({
          path: name,
          additions: 1,
          deletions: 0,
        })),
      );
      svn(cwd, "revert", "a.txt");
      const plugin = svn(path.join(cwd, "old/Our plugin"), "commit", "-m", "plugin");
      const updated = svn(cwd, "update");
      assert.include(theirs, "Committed revision");
      assert.strictEqual(
        yield* endTurnAfter(mine, `${plugin}${updated}`),
        "0 2 b.txt\n1 0 città 100%.txt\n1 0 mine.txt\n1 0 old/Our plugin/x.txt",
      );
      assert.strictEqual(yield* endTurnAfter(), "");

      svn(cwd, "propdel", "svn:externals", "old");
      svn(cwd, "commit", "-m", "no external");
      svn(cwd, "update");
      yield* endTurnAfter();
      svn(cwd, "mv", "old", "moved");
      const moved = svn(cwd, "commit", "-m", "move");
      svn(cwd, "update");
      assert.strictEqual(
        yield* endTurnAfter(moved),
        "2 0 moved/x.txt\n2 0 moved/y.txt\n0 2 old/x.txt\n0 2 old/y.txt",
      );
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("tells incoming revisions from its own commits", () =>
    Effect.gen(function* () {
      const { cwd, colleague, write, fileSystem, path } = yield* makeCheckout;
      const service = yield* WorkingCopyService.WorkingCopyService;
      const incoming = (file?: string) =>
        service
          .getLog({ cwd, limit: 10, ...(file === undefined ? {} : { path: file }) })
          .pipe(Effect.map((log) => log.incoming));
      assert.deepStrictEqual(yield* incoming(), []);
      yield* fileSystem.writeFileString(path.join(colleague, "theirs.txt"), "changed\n");
      svn(colleague, "commit", "-m", "r2, theirs");
      yield* write("mine.txt", "first\n");
      svn(cwd, "commit", "-m", "r3, mine");
      yield* write("mine.txt", "second\n");
      svn(cwd, "commit", "-m", "r4, the same file again");
      svn(cwd, "rm", "old/x.txt");
      svn(cwd, "commit", "-m", "r5, only a deletion");
      assert.deepStrictEqual(yield* incoming(), ["r2"]);
      assert.deepStrictEqual(yield* incoming("theirs.txt"), ["r2"]);
      assert.deepStrictEqual(yield* incoming("mine.txt"), []);
      svn(cwd, "update");
      assert.deepStrictEqual(yield* incoming(), []);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSvn)("takes a lock from whoever holds it only when told to", () =>
    Effect.gen(function* () {
      const { cwd, colleague } = yield* makeCheckout;
      const service = yield* WorkingCopyService.WorkingCopyService;
      svn(colleague, "lock", "--username", "bob", "a.txt");
      const refused = yield* service.lock({ cwd, paths: ["a.txt"] }).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "WorkingCopyActionError", lockedBy: "bob" });
      yield* service.lock({ cwd, paths: ["a.txt"], force: true });
      assert.include(svn(cwd, "status"), "a.txt");
    }).pipe(Effect.scoped),
  );

  it.effect("deletes a thread's checkpoints with the texts only they name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-svn-checkpoints-" });
      const root = path.join(stateDir, "svn-checkpoints");
      const file = (content: string) => ({
        content,
        base: null,
        clean: false,
        commits: 0,
        stamp: "",
      });
      const write = Effect.fnUntraced(function* (name: string, text: string) {
        const target = path.join(root, name);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, text);
        yield* fileSystem.utimes(target, 0, 0);
      });
      for (const [scope, texts] of [
        ["gone", ["aa1", "bb2"]],
        ["kept", ["bb2"]],
      ] as const) {
        const files = Object.fromEntries(texts.map((name) => [name, file(`text:${name}`)]));
        yield* write(
          `refs/${scope}/ordinal/0.json`,
          JSON.stringify({ capturedAt: 0, newest: 1, files }),
        );
      }
      yield* write("objects/aa/aa1", "a");
      yield* write("objects/bb/bb2", "b");
      yield* TestClock.adjust("2 hours");
      yield* removeSvnCheckpoints(stateDir, [`${CHECKPOINT_REFS_PREFIX}/gone/ordinal/`]);
      const left = yield* fileSystem.readDirectory(root, { recursive: true });
      assert.sameMembers(
        left.map((name) => path.basename(name)).filter((name) => /\d/.test(name)),
        ["0.json", "bb2"],
      );
    }).pipe(Effect.scoped),
  );
});
