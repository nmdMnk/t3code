// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds real Git repositories before the service runs.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkingCopyService from "./WorkingCopyService.ts";

// Fast commits share a second, which must not change the order they are listed in.
const DATE = "2026-01-02T03:04:05Z";
const SAME_SECOND = { ...process.env, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE };

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Ann", "-c", "user.email=ann@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: SAME_SECOND },
  ).trim();

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-working-copy-" });
const layer = WorkingCopyService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsProcess.layer,
      GitVcsDriver.layer,
      Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
      ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ProviderRegistry.layerEmpty,
      Layer.succeed(
        TextGeneration.TextGeneration,
        TextGenerationOperations.fromRunner("Test", () => Effect.die("Messages are given.")),
      ),
      ServerSettings.layerTest(),
    ).pipe(Layer.provide(layerConfig)),
  ),
  Layer.provide(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A clone with one pushed commit, and what a colleague pushes from another clone. */
const makeClone = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* WorkingCopyService.WorkingCopyService;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-working-copy-" }),
  );
  const clone = (name: string) => {
    git(root, "clone", "-q", "remote.git", name);
    const folder = path.join(root, name);
    for (const [key, value] of [
      ["user.name", "Ann"],
      ["user.email", "ann@example.com"],
      ["core.autocrlf", "false"],
      ["commit.gpgsign", "false"],
    ] as const) {
      git(folder, "config", key, value);
    }
    return folder;
  };
  git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
  const cwd = clone("mine");
  const write = (file: string, text: string, folder = cwd) =>
    Effect.gen(function* () {
      const target = path.join(folder, file);
      yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
      yield* fileSystem.writeFileString(target, text);
    });
  yield* write("a.txt", "one\ntwo\nthree\n");
  yield* write("src/old name.txt", "same\ntext\nin\nboth\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "first");
  git(cwd, "push", "-q", "-u", "origin", "main");
  git(cwd, "remote", "set-head", "origin", "main");
  /** `S` or `-` for staged or not, the status and the path. */
  const list = service
    .getStatus({ cwd })
    .pipe(
      Effect.map(({ workingCopy }) =>
        workingCopy!.entries.map(
          (entry) => `${entry.staged ? "S" : "-"} ${entry.status} ${entry.path}`,
        ),
      ),
    );
  return { root, cwd, clone, write, list, service, fileSystem, path };
});

it.layer(layer)("Git in the Source control panel", (it) => {
  it.effect("stages, unstages and discards single files", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service, fileSystem, path } = yield* makeClone;
      yield* write("a.txt", "one\nTWO\nthree\n");
      yield* write("new folder/ù [x].txt", "new\n");
      git(cwd, "mv", "src/old name.txt", "src/renamed.txt");
      assert.deepStrictEqual(yield* list, [
        "S renamed src/renamed.txt",
        "- modified a.txt",
        "- unversioned new folder/ù [x].txt",
      ]);

      yield* service.setStaged({ cwd, paths: ["a.txt", "new folder/ù [x].txt"], staged: true });
      yield* write("a.txt", "one\nTWO\nTHREE\n");
      const diffOf = (staged: boolean) =>
        service
          .getFileDiff({ cwd, path: "a.txt", staged })
          .pipe(Effect.map(({ patch }) => patch.match(/^[+-]\w+$/gm)));
      assert.deepStrictEqual(yield* diffOf(true), ["-two", "+TWO"]);
      assert.deepStrictEqual(yield* diffOf(false), ["-three", "+THREE"]);

      yield* service.setStaged({
        cwd,
        paths: ["src/renamed.txt", "new folder/ù [x].txt"],
        staged: false,
      });
      assert.deepStrictEqual(yield* list, [
        "S modified a.txt",
        "- modified a.txt",
        "- deleted src/old name.txt",
        "- unversioned new folder/ù [x].txt",
        "- unversioned src/renamed.txt",
      ]);

      yield* service.revert({
        cwd,
        paths: ["a.txt", "src/old name.txt", "new folder/ù [x].txt"],
      });
      assert.deepStrictEqual(yield* list, ["S modified a.txt", "- unversioned src/renamed.txt"]);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "a.txt")),
        "one\nTWO\nthree\n",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("commits what is staged, or everything when nothing is", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service } = yield* makeClone;
      yield* write("a.txt", "changed\n");
      yield* write("b.txt", "new\n");
      yield* service.setStaged({ cwd, paths: ["a.txt"], staged: true });
      yield* service.commit({ cwd, paths: [], staged: true, message: "only a\n\nWith a body" });
      assert.deepStrictEqual(yield* list, ["- unversioned b.txt"]);
      assert.strictEqual(git(cwd, "log", "-1", "--format=%B"), "only a\n\nWith a body");

      yield* service.commit({ cwd, paths: [], staged: false, message: "the rest" });
      assert.deepStrictEqual(yield* list, []);
      const again = yield* service.commit({ cwd, paths: [], staged: false, message: "none" });
      assert.strictEqual(again.status, "skipped_no_changes");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a project inside a repository with the files around it", () =>
    Effect.gen(function* () {
      const { cwd, write, service, path } = yield* makeClone;
      const inner = path.join(cwd, "src");
      yield* write("a.txt", "changed\n");
      yield* write("src/x.txt", "new\n");
      const { workingCopy } = yield* service.getStatus({ cwd: inner });
      const paths = workingCopy!.entries.map((entry) => entry.path);
      assert.deepStrictEqual(paths, ["../a.txt", "x.txt"]);
      yield* service.setStaged({ cwd: inner, paths, staged: true });
      assert.strictEqual(git(cwd, "diff", "--cached", "--name-only"), "a.txt\nsrc/x.txt");
      const diff = yield* service.getFileDiff({ cwd: inner, path: "../a.txt", staged: true });
      assert.strictEqual(diff.content, "text");
    }).pipe(Effect.scoped),
  );

  it.effect("resolves a merge conflict to one side", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service, fileSystem, path } = yield* makeClone;
      git(cwd, "switch", "-q", "-c", "side");
      yield* write("a.txt", "theirs\n");
      git(cwd, "commit", "-qam", "theirs");
      git(cwd, "switch", "-q", "main");
      yield* write("a.txt", "mine\n");
      git(cwd, "commit", "-qam", "mine");
      assert.throws(() => git(cwd, "merge", "side"));
      assert.deepStrictEqual(yield* list, ["- conflicted a.txt"]);
      const diff = yield* service.getFileDiff({ cwd, path: "a.txt" });
      assert.include(diff.patch, "+<<<<<<<");
      yield* service
        .commit({ cwd, paths: [], staged: false, message: "too early" })
        .pipe(Effect.flip);
      yield* service.resolve({ cwd, paths: ["a.txt"], resolution: "theirs" });
      assert.deepStrictEqual(yield* list, ["S modified a.txt"]);
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "a.txt")), "theirs\n");

      yield* service.setStaged({ cwd, paths: ["a.txt"], staged: false });
      yield* write("a.txt", "mine\n");
      const { workingCopy } = yield* service.getStatus({ cwd });
      assert.deepInclude(workingCopy, { merging: true, totalEntries: 0 });
      const merge = yield* service.commit({ cwd, paths: [], staged: false });
      assert.deepInclude(merge, { status: "created", subject: "Merge branch 'side'" });
      assert.strictEqual((yield* service.getStatus({ cwd })).workingCopy?.merging, false);
    }).pipe(Effect.scoped),
  );

  it.effect("pulls into a branch that has its own commits, and aborts the merge", () =>
    Effect.gen(function* () {
      const { cwd, clone, write, list, service } = yield* makeClone;
      const colleague = clone("colleague");
      const theirs = Effect.fnUntraced(function* (file: string, text: string) {
        yield* write(file, text, colleague);
        git(colleague, "add", "-A");
        git(colleague, "commit", "-q", "-m", `theirs ${file}`);
        git(colleague, "push", "-q");
      });
      git(cwd, "config", "pull.rebase", "false");
      yield* theirs("theirs.txt", "x\n");
      yield* write("mine.txt", "x\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-q", "-m", "mine");
      yield* write("src/old name.txt", "uncommitted\n");
      assert.deepInclude(yield* service.update({ cwd }), { status: "updated", conflicts: 0 });
      assert.deepStrictEqual(yield* list, ["- modified src/old name.txt"]);
      assert.deepInclude(yield* service.update({ cwd }), { status: "already_up_to_date" });

      git(colleague, "pull", "-q");
      yield* theirs("src/old name.txt", "theirs\n");
      const blocked = yield* service.update({ cwd }).pipe(Effect.flip);
      assert.include(blocked.message, "your uncommitted changes in src/old name.txt");

      git(cwd, "add", "-A");
      const staged = yield* service.update({ cwd }).pipe(Effect.flip);
      assert.include(staged.message, "while changes are staged");

      git(cwd, "commit", "-qam", "mine too");
      assert.deepInclude(yield* service.update({ cwd }), { status: "updated", conflicts: 1 });
      assert.include((yield* service.update({ cwd }).pipe(Effect.flip)).message, "abort");
      yield* service.abortMerge({ cwd });
      const { workingCopy } = yield* service.getStatus({ cwd });
      assert.deepInclude(workingCopy, { merging: false, totalEntries: 0 });

      git(cwd, "config", "pull.rebase", "true");
      assert.include((yield* service.update({ cwd }).pipe(Effect.flip)).message, "rebase");
    }).pipe(Effect.scoped),
  );

  it.effect("amends the last commit unless it was pushed", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service } = yield* makeClone;
      const amend = (message = "") =>
        service.commit({ cwd, paths: [], staged: false, message, amend: true });
      const body = () => git(cwd, "log", "-1", "--format=%B");
      const pushed = yield* amend("other").pipe(Effect.flip);
      assert.include(pushed.message, "already on origin/main");

      yield* write("b.txt", "new\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-q", "-m", "second\n\nWhy");
      yield* write("a.txt", "staged\n");
      git(cwd, "add", "-A");
      yield* write("b.txt", "not staged\n");
      assert.deepInclude(yield* amend(), { status: "created", subject: "second" });
      assert.strictEqual(body(), "second\n\nWhy");
      assert.strictEqual(git(cwd, "show", "--name-only", "--format="), "a.txt\nb.txt");
      assert.deepStrictEqual(yield* list, ["- modified b.txt"]);

      assert.include((yield* amend().pipe(Effect.flip)).message, "Stage the changes");
      yield* amend("#2 reworded");
      assert.strictEqual(body(), "#2 reworded");
      assert.strictEqual(git(cwd, "rev-list", "--count", "HEAD"), "2");
      assert.deepStrictEqual(yield* list, ["- modified b.txt"]);

      git(cwd, "checkout", "-q", "HEAD~", "--", "a.txt");
      git(cwd, "rm", "-q", "--cached", "b.txt");
      assert.include((yield* amend().pipe(Effect.flip)).message, "Nothing would be left");
    }).pipe(Effect.scoped),
  );

  it.effect("stashes changes and brings them back", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service, fileSystem, path } = yield* makeClone;
      const stashes = service.getStashes({ cwd }).pipe(Effect.map((result) => result.stashes));
      const use = (id: string, action: "apply" | "pop" | "drop") =>
        service.stashAction({ cwd, id, action });
      const inner = path.join(cwd, "src");
      yield* write("a.txt", "changed\n");
      yield* write("new.txt", "new\n");
      yield* service.createStash({ cwd: inner, staged: false, message: "all: of it" });
      assert.deepStrictEqual(yield* list, []);
      yield* write("b.txt", "staged\n");
      git(cwd, "add", "-A");
      yield* write("a.txt", "stays\n");
      yield* service.createStash({ cwd, staged: true });
      assert.deepStrictEqual(yield* list, ["- modified a.txt"]);
      const [staged, all] = yield* stashes;
      assert.strictEqual(staged?.branch, "main");
      assert.match(staged!.message, /^WIP on main: [0-9a-f]+ first$/);
      assert.deepInclude(all, { branch: "main", message: "all: of it" });

      const inStash = { cwd, revision: all!.id, stash: true };
      const { files } = yield* service.getRevisionFiles(inStash);
      assert.deepStrictEqual(
        files.map((file) => `${file.status} ${file.path}`),
        ["modified a.txt", "added new.txt"],
      );
      const added = yield* service.getRevisionDiff({ ...inStash, file: "new.txt" });
      assert.include(added.patch, "+new");
      const changed = yield* service.getRevisionDiff({ ...inStash, file: "a.txt" });
      assert.include(changed.patch, "+changed");

      const blocked = yield* use(all!.id, "pop").pipe(Effect.flip);
      assert.include(blocked.message, "your uncommitted changes in a.txt");
      yield* service.revert({ cwd, paths: ["a.txt"] });
      yield* write("new.txt", "in the way\n");
      assert.include((yield* use(all!.id, "pop").pipe(Effect.flip)).message, "new.txt");
      assert.deepStrictEqual(yield* list, ["- unversioned new.txt"]);
      yield* fileSystem.remove(path.join(cwd, "new.txt"));
      yield* use(all!.id, "apply");
      assert.deepStrictEqual(yield* list, ["- modified a.txt", "- unversioned new.txt"]);
      assert.lengthOf(yield* stashes, 2);

      yield* service.revert({ cwd, paths: ["a.txt", "new.txt"] });
      yield* write("a.txt", "other\n");
      git(cwd, "commit", "-qam", "other");
      assert.deepStrictEqual(yield* use(all!.id, "pop"), { conflicts: 1 });
      assert.lengthOf(yield* stashes, 2);
      const conflicted = yield* service.createStash({ cwd, staged: false }).pipe(Effect.flip);
      assert.include(conflicted.message, "a.txt is in conflict");
      git(cwd, "reset", "-q", "--hard");
      yield* use(all!.id, "drop");
      assert.deepStrictEqual(yield* stashes, [staged!]);
      assert.include((yield* use(all!.id, "drop").pipe(Effect.flip)).message, "gone");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps no stash of staged lines that it cannot take out", () =>
    Effect.gen(function* () {
      const { cwd, write, list, service } = yield* makeClone;
      yield* write("a.txt", "one\nstaged\nthree\n");
      git(cwd, "add", "-A");
      yield* write("a.txt", "one\nchanged again\nthree\n");
      const refused = yield* service.createStash({ cwd, staged: true }).pipe(Effect.flip);
      assert.include(refused.message, "more changes on the same lines");
      assert.deepStrictEqual(yield* list, ["S modified a.txt", "- modified a.txt"]);
      assert.deepStrictEqual(yield* service.getStashes({ cwd }), { stashes: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("logs the branch with its upstream, merges and what each commit changed", () =>
    Effect.gen(function* () {
      const { cwd, clone, write, service } = yield* makeClone;
      const colleague = clone("colleague");
      yield* write("theirs.txt", "x\n", colleague);
      git(colleague, "add", "-A");
      git(colleague, "commit", "-q", "-m", "theirs");
      git(colleague, "push", "-q");

      git(cwd, "switch", "-q", "-c", "topic");
      git(cwd, "mv", "src/old name.txt", "moved.txt");
      git(cwd, "commit", "-q", "-m", "move");
      git(cwd, "switch", "-q", "main");
      git(cwd, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
      git(cwd, "tag", "v1");
      git(cwd, "fetch", "-q");

      const { workingCopy } = yield* service.getStatus({ cwd });
      assert.deepInclude(workingCopy, { location: "main", ahead: 2, behind: 1 });
      const log = yield* service.getLog({ cwd, limit: 10 });
      const find = (message: string) =>
        log.revisions.find((revision) => revision.message === message)!;
      assert.lengthOf(log.revisions, 4);
      const merge = find("merge topic");
      assert.deepStrictEqual(merge.parents, [find("first").id, find("move").id]);
      assert.deepStrictEqual(merge.refs, [
        { name: "main", kind: "current" },
        { name: "v1", kind: "tag" },
      ]);
      assert.deepStrictEqual(find("theirs").refs, [{ name: "origin/main", kind: "upstream" }]);
      assert.deepStrictEqual(log.incoming, [find("theirs").id]);

      const files = yield* service.getRevisionFiles({ cwd, revision: merge.id });
      assert.deepStrictEqual(files.files, [
        {
          path: "moved.txt",
          kind: "file",
          status: "renamed",
          copiedFrom: "src/old name.txt",
        },
      ]);
      const first = yield* service.getRevisionDiff({
        cwd,
        revision: find("first").id,
        file: "a.txt",
      });
      assert.include(first.patch, "+three");

      const moved = yield* service.getLog({ cwd, path: "moved.txt", limit: 10 });
      assert.deepStrictEqual(
        moved.revisions.map((revision) => revision.message),
        ["move", "first"],
      );
      yield* service.getRevisionFiles({ cwd, revision: "--output=stolen" }).pipe(Effect.flip);
    }).pipe(Effect.scoped),
  );
});
