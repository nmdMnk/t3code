import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { VcsCheckpointStorageError, VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import { withoutConflictLeftovers } from "@t3tools/contracts/workingCopy";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import { CHECKPOINT_REFS_PREFIX, type VcsCheckpointOps } from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  checkpointChanges,
  type CheckpointContent,
  type CheckpointFile,
  checkpointPatch,
  committedFiles,
  committedRevisions,
  parseSvnListedFiles,
  parseSvnRoots,
  readVerboseStatus,
  SvnCheckpoint,
} from "./svnCheckpoints.ts";
import { svnTarget, svnUrlAt } from "./svnCommands.ts";
import { contentlessPatch, parseSvnStatus } from "./svnOutput.ts";

// A turn that changes more than this is not reviewed file by file.
const MAX_FILES = 2_000;
const TEXT_MAX_BYTES = 1_000_000;
const STATUS_TIMEOUT_MS = 180_000;
// About 300,000 files. A larger working copy goes without the turn's own commits.
const VERBOSE_STATUS_MAX_BYTES = 96_000_000;
const STATUS_MAX_BYTES = 32_000_000;
const REPOSITORY_READ_TIMEOUT_MS = 30_000;
// An object is written before the checkpoint that names it.
// Each costs a request to the server.
const MAX_COMMITS = 50;
const MAX_FOLDER_FILES = 500;
const UNUSED_OBJECT_AGE_MS = 60 * 60_000;

interface OwnCommit {
  /** Where the version before the turn's first commit is; null when there was none. */
  readonly before: { readonly cwd: string; readonly url: string } | null;
  readonly commits: number;
}

/** What svn answers for a path that a revision does not have. */
const NOT_IN_REVISION = /E160013|E195012|E200009|E155010/;

const checkpointsRoot = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "svn-checkpoints");

const refPath = (path: Path.Path, stateDir: string, ref: string) =>
  path.join(
    checkpointsRoot(path, stateDir),
    "refs",
    ...ref
      .slice(CHECKPOINT_REFS_PREFIX.length + 1)
      .split("/")
      .map((part) => part.replace(/[^\w-]/g, "_")),
  );

const checkpointJson = Schema.fromJsonString(SvnCheckpoint);
const decodeCheckpoint = Schema.decodeUnknownEffect(checkpointJson);
const encodeCheckpoint = Schema.encodeEffect(checkpointJson);

/** Deletes the checkpoints under these ref prefixes, then the texts that no checkpoint names. */
export const removeSvnCheckpoints = Effect.fn("WorkingCopyCheckpoints.removeSvnCheckpoints")(
  function* (stateDir: string, prefixes: Iterable<string>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = checkpointsRoot(path, stateDir);
    let removed = false;
    for (const prefix of prefixes) {
      if (!prefix.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)) continue;
      const folder = refPath(path, stateDir, prefix.replace(/\/$/, ""));
      if (!(yield* fileSystem.exists(folder))) continue;
      yield* fileSystem.remove(folder, { recursive: true });
      removed = true;
    }
    if (!removed) return;
    const used = new Set<string>();
    const list = (folder: string) =>
      fileSystem
        .readDirectory(path.join(root, folder), { recursive: true })
        .pipe(Effect.map((names) => names.map((name) => path.join(root, folder, name))));
    for (const file of yield* list("refs")) {
      if (!file.endsWith(".json")) continue;
      const { files } = yield* fileSystem
        .readFileString(file)
        .pipe(Effect.flatMap(decodeCheckpoint));
      for (const { content, base } of Object.values(files)) {
        for (const name of [content, base]) if (name?.startsWith("text:")) used.add(name.slice(5));
      }
    }
    const now = yield* Clock.currentTimeMillis;
    for (const file of yield* list("objects")) {
      if (used.has(path.basename(file))) continue;
      const info = yield* fileSystem.stat(file);
      const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? now;
      if (info.type === "File" && now - modified > UNUSED_OBJECT_AGE_MS) {
        yield* fileSystem.remove(file, { force: true });
      }
    }
  },
);

/**
 * Checkpoints of an SVN folder. SVN has nowhere to keep a snapshot, and a game project is too large
 * to copy, so one holds only the files that differ from the repository. For the rest the
 * repository's own version stands in, which svn keeps on disk.
 */
export const makeWorkingCopyCheckpoints = Effect.fn("WorkingCopyCheckpoints.make")(function* (
  /** The files in an unversioned entry, which svn lists only as its topmost folder. */
  listNewFiles: (cwd: string, entry: string, limit: number) => Effect.Effect<ReadonlyArray<string>>,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const windowsPaths = (yield* HostProcess.Platform) === "win32";
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const objects = path.join(checkpointsRoot(path, stateDir), "objects");

  const stored =
    (operation: string, cwd: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new VcsCheckpointStorageError({ operation, cwd, stage: "publish", cause }),
        ),
      );
  const unsupported = (operation: string) =>
    Effect.fail(
      new VcsUnsupportedOperationError({
        operation,
        kind: "unknown",
        detail: "SVN checkpoints are only compared.",
      }),
    );

  const refFile = (ref: string) => `${refPath(path, stateDir, ref)}.json`;

  // A server that stops halfway must not leave half a file under its final name.
  const writeWhole = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    const partial = `${file}.tmp`;
    yield* fileSystem.writeFileString(partial, text);
    yield* fileSystem.rename(partial, file);
  });

  const objectFile = (hash: string) => path.join(objects, hash.slice(0, 2), hash);

  // Files often hold the same text, and Windows refuses to replace one that is being written.
  const objectWriter = yield* Semaphore.make(1);
  const saveText = Effect.fnUntraced(function* (text: string) {
    // A byte order mark is lost on one of the two ways a text is read.
    const plain = text.replace(/^\uFEFF/, "");
    const hash = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(plain)));
    const file = objectFile(hash);
    yield* Effect.gen(function* () {
      if (!(yield* fileSystem.exists(file))) return yield* writeWhole(file, plain);
      const now = yield* Clock.currentTimeMillis;
      yield* fileSystem.utimes(file, now / 1000, now / 1000).pipe(Effect.ignore);
    }).pipe(objectWriter.withPermit);
    return `text:${hash}`;
  });

  const read = Effect.fnUntraced(function* (ref: string) {
    const file = refFile(ref);
    if (!(yield* fileSystem.exists(file))) return null;
    return yield* fileSystem.readFileString(file).pipe(Effect.flatMap(decodeCheckpoint));
  });

  const readStatus = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const run = (options: ReadonlyArray<string>, maxOutputBytes: number) =>
      vcsProcess.run({
        operation,
        command: "svn",
        args: ["status", "--xml", ...options, "--non-interactive"],
        cwd,
        timeoutMs: STATUS_TIMEOUT_MS,
        maxOutputBytes,
        outputMode: "error",
      });
    const { changed, newest, committed, externals } = yield* run(
      ["--verbose"],
      VERBOSE_STATUS_MAX_BYTES,
    ).pipe(
      Effect.map(({ stdout }) => readVerboseStatus(stdout, windowsPaths)),
      Effect.catchTags({
        VcsProcessOutputLimitError: () =>
          run([], STATUS_MAX_BYTES).pipe(
            Effect.map(({ stdout }) => ({
              changed: stdout,
              newest: 0,
              committed: [],
              externals: [],
            })),
          ),
      }),
    );
    const entries = withoutConflictLeftovers(parseSvnStatus(changed, windowsPaths)).filter(
      (entry) => entry.status !== "unchanged",
    );
    return { entries, newest, committed, externals };
  });

  /** The files that went with a folder deleted outside svn, which lists only the folder. */
  const filesOfMissing = (operation: string, cwd: string, name: string) =>
    vcsProcess
      .run({
        operation,
        command: "svn",
        args: ["status", "--verbose", "--xml", "--non-interactive", "--", svnTarget(name)],
        cwd,
        timeoutMs: STATUS_TIMEOUT_MS,
        maxOutputBytes: STATUS_MAX_BYTES,
        outputMode: "error",
      })
      .pipe(
        Effect.map(({ stdout }) =>
          parseSvnStatus(stdout, windowsPaths).flatMap((entry) =>
            entry.status === "missing" ? [entry.path] : [],
          ),
        ),
        Effect.orElseSucceed(() => [name]),
      );

  /** Null for a folder, or a link: svn versions those by themselves. */
  const readFromDisk = Effect.fnUntraced(function* (
    cwd: string,
    name: string,
    known: CheckpointFile | undefined,
  ) {
    const target = path.join(cwd, name);
    const isLink = yield* fileSystem.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) return null;
    const info = yield* fileSystem.stat(target).pipe(Effect.option);
    if (Option.isNone(info)) return { content: null, stamp: "" };
    if (info.value.type !== "File") return null;
    const size = Number(info.value.size);
    const stamp = `${size}:${Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0}`;
    if (known !== undefined && known.stamp === stamp) return { content: known.content, stamp };
    const opaque = { content: `opaque:${stamp}`, stamp };
    if (size > TEXT_MAX_BYTES) return opaque;
    const bytes = yield* fileSystem.readFile(target).pipe(Effect.option);
    // An editor or a build can hold it, or have just deleted it.
    if (Option.isNone(bytes) || bytes.value.includes(0)) return opaque;
    return { content: yield* saveText(new TextDecoder().decode(bytes.value)), stamp };
  });

  /** The repository's version. Undefined when it cannot be told, null when it has none. */
  const readRepository = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    /** A path or URL as svn takes it, with the revision to read. */
    target: string,
    revision?: string,
  ) {
    const result = yield* vcsProcess
      .run({
        operation,
        command: "svn",
        args: [
          "cat",
          ...(revision === undefined ? [] : ["--revision", revision]),
          "--non-interactive",
          "--",
          target,
        ],
        cwd,
        timeoutMs: REPOSITORY_READ_TIMEOUT_MS,
        maxOutputBytes: TEXT_MAX_BYTES,
        outputMode: "truncate",
        allowNonZeroExit: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(result)) return undefined;
    const { exitCode, stdout, stderr, stdoutTruncated } = result.value;
    if (stdoutTruncated || stdout.includes("\0")) return `opaque:${revision ?? target}`;
    if (exitCode !== 0) return NOT_IN_REVISION.test(stderr) ? null : undefined;
    return yield* saveText(stdout);
  });

  /** What the turn's own commits changed, wherever the folder has been updated to since. */
  const readOwnCommits = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    revisions: ReadonlySet<number>,
    externals: ReadonlyArray<string>,
    sinceSeconds: number,
  ) {
    const own = new Map<string, OwnCommit>();
    const svn = (folder: string, args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation,
          command: "svn",
          args: [args[0]!, "--xml", "--non-interactive", ...args.slice(1)],
          cwd: folder,
          timeoutMs: REPOSITORY_READ_TIMEOUT_MS,
          maxOutputBytes: STATUS_MAX_BYTES,
          outputMode: "error",
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map(({ stdout }) => stdout),
          Effect.orElseSucceed(() => ""),
        );
    if (revisions.size === 0) return own;
    const roots = parseSvnRoots(
      yield* svn(cwd, ["info", "--", ".", ...externals.map(svnTarget)]),
      windowsPaths,
    );
    for (const revision of [...revisions].sort((a, b) => a - b).slice(0, MAX_COMMITS)) {
      for (const { folder, repository } of roots) {
        const root = path.join(cwd, folder);
        const log = yield* svn(root, [
          "log",
          "--verbose",
          "--revision",
          String(revision),
          "--",
          ".@HEAD",
        ]);
        const files = committedFiles(
          log,
          roots.filter((other) => other.repository === repository),
          sinceSeconds,
        );
        for (const file of files) {
          const add = (name: string, before: string | null) => {
            const earlier = own.get(name);
            own.set(name, {
              before: earlier
                ? earlier.before
                : before === null
                  ? null
                  : { cwd: root, url: svnUrlAt("^", before, revision - 1) },
              commits: (earlier?.commits ?? 0) + 1,
            });
          };
          if (file.kind === "file") {
            add(file.name, file.status === "added" ? null : file.path);
          } else if (file.status === "deleted" || file.copiedFrom !== null) {
            // The log names only the folder.
            const isGone = file.status === "deleted";
            const url = svnUrlAt("^", file.path, isGone ? revision - 1 : revision);
            const listed = parseSvnListedFiles(
              yield* svn(root, ["list", "--recursive", "--", url]),
            );
            for (const inside of listed.slice(0, MAX_FOLDER_FILES)) {
              add(`${file.name}/${inside}`, isGone ? `${file.path}/${inside}` : null);
            }
          }
        }
        if (files.length > 0) break;
      }
    }
    return own;
  });

  const captureCheckpoint: VcsCheckpointOps["captureCheckpoint"] = Effect.fn(
    "WorkingCopyCheckpoints.captureCheckpoint",
  )(function* (input) {
    const operation = "WorkingCopyCheckpoints.captureCheckpoint";
    const { cwd } = input;
    const isExcluded = (name: string) =>
      input.excludePaths?.some((folder) => name === folder || name.startsWith(`${folder}/`)) ===
      true;
    const previous =
      input.previousCheckpointRef === undefined
        ? null
        : yield* read(input.previousCheckpointRef).pipe(stored(operation, cwd));
    const capturedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const { entries, newest, committed, externals } = yield* readStatus(operation, cwd);

    /** Changed files, and whether the repository has a version of them. */
    const changed = new Map<string, boolean>();
    for (const entry of entries) {
      if (changed.size >= MAX_FILES) break;
      const names =
        entry.status === "unversioned"
          ? yield* listNewFiles(cwd, entry.path, MAX_FILES - changed.size)
          : entry.status === "missing"
            ? yield* filesOfMissing(operation, cwd, entry.path)
            : [entry.path];
      const versioned = entry.status !== "unversioned" && entry.status !== "added";
      for (const name of names) if (!isExcluded(name)) changed.set(name, versioned);
    }
    const commits = new Map(
      previous === null || newest === 0
        ? []
        : committed.flatMap(({ path: name, revision }) =>
            revision > previous.newest && !isExcluded(name) ? [[name, revision] as const] : [],
          ),
    );
    const own =
      previous === null || input.commandOutputs === undefined
        ? new Map<string, OwnCommit>()
        : yield* readOwnCommits(
            operation,
            cwd,
            committedRevisions(yield* input.commandOutputs),
            externals,
            previous.capturedAt,
          );
    const names = new Set([
      ...changed.keys(),
      ...[...own.keys()].filter((name) => !isExcluded(name)),
      ...commits.keys(),
      ...Object.keys(previous?.files ?? {}).filter((name) => !isExcluded(name)),
    ]);

    const files = yield* Effect.forEach(
      names,
      Effect.fnUntraced(function* (name) {
        const known = previous?.files[name];
        const onDisk = yield* readFromDisk(cwd, name, known);
        if (onDisk === null) return [];
        const committedIn = commits.get(name);
        let base: CheckpointContent | undefined = known?.base ?? null;
        if (known === undefined && previous !== null) {
          const committedByTurn = own.get(name);
          base =
            committedByTurn !== undefined
              ? committedByTurn.before === null
                ? null
                : yield* readRepository(
                    operation,
                    committedByTurn.before.cwd,
                    committedByTurn.before.url,
                  )
              : committedIn !== undefined
                ? yield* readRepository(operation, cwd, svnTarget(name), String(committedIn - 1))
                : changed.get(name) === true
                  ? yield* readRepository(operation, cwd, svnTarget(name), "BASE")
                  : null;
          // Showing the whole file as new would be worse than leaving it out.
          if (base === undefined) return [];
          // A deleted folder, or a file that came and went.
          if (base === null && onDisk.content === null) return [];
        }
        const file: CheckpointFile = {
          ...onDisk,
          base,
          clean: !changed.has(name),
          commits:
            (known?.commits ?? 0) + (own.get(name)?.commits ?? (committedIn === undefined ? 0 : 1)),
        };
        return [[name, file] as const];
      }),
      { concurrency: 8 },
    ).pipe(stored(operation, cwd));

    const checkpoint: SvnCheckpoint = {
      capturedAt,
      newest: Math.max(newest, previous?.newest ?? 0),
      files: Object.fromEntries(files.flat()),
    };
    yield* encodeCheckpoint(checkpoint).pipe(
      Effect.flatMap((json) => writeWhole(refFile(input.checkpointRef), json)),
      stored(operation, cwd),
    );
    return previous === null || input.previousCheckpointRef === undefined
      ? null
      : {
          from: input.previousCheckpointRef,
          to: input.checkpointRef,
          fromCapturedAt: String(previous.capturedAt),
          startHead: "",
          endHead: "",
          unchanged: checkpointChanges(previous, checkpoint).length === 0,
        };
  });

  const textOf = (content: CheckpointContent) =>
    content === null
      ? Effect.succeed(null)
      : fileSystem.readFileString(objectFile(content.slice("text:".length)));

  const diffCheckpoints: VcsCheckpointOps["diffCheckpoints"] = Effect.fn(
    "WorkingCopyCheckpoints.diffCheckpoints",
  )(function* (input) {
    const operation = "WorkingCopyCheckpoints.diffCheckpoints";
    const [from, to] = yield* Effect.all([
      read(input.fromCheckpointRef),
      read(input.toCheckpointRef),
    ]).pipe(stored(operation, input.cwd));
    if (from === null || to === null) {
      return yield* Effect.fail("The checkpoint is gone.").pipe(stored(operation, input.cwd));
    }
    const wanted = input.filePaths === undefined ? null : new Set(input.filePaths);
    const parts: string[] = [];
    for (const change of checkpointChanges(from, to)) {
      const name = change.path;
      if (wanted !== null && !wanted.has(name)) continue;
      if (input.excludePaths?.some((folder) => name.startsWith(`${folder}/`))) continue;
      if (change.from?.startsWith("opaque:") || change.to?.startsWith("opaque:")) {
        const kind = change.from === null ? "new" : change.to === null ? "deleted" : "change";
        parts.push(
          input.format === "numstat" ? `-\t-\t${name}\0` : contentlessPatch(name, kind, null, true),
        );
        continue;
      }
      const [before, after] = yield* Effect.all([textOf(change.from), textOf(change.to)]).pipe(
        stored(operation, input.cwd),
      );
      const compared = checkpointPatch(name, before, after, input.ignoreWhitespace);
      if (compared === null) continue;
      parts.push(
        input.format === "numstat"
          ? `${compared.additions}\t${compared.deletions}\t${name}\0`
          : compared.patch,
      );
      yield* Effect.yieldNow;
    }
    return parts.join("");
  });

  const hasCheckpointRef: VcsCheckpointOps["hasCheckpointRef"] = ({ cwd, checkpointRef }) =>
    fileSystem
      .exists(refFile(checkpointRef))
      .pipe(stored("WorkingCopyCheckpoints.hasCheckpointRef", cwd));

  const copyCheckpointRef: VcsCheckpointOps["copyCheckpointRef"] = Effect.fn(
    "WorkingCopyCheckpoints.copyCheckpointRef",
  )(
    function* ({ fromCheckpointRef, toCheckpointRef }) {
      const [from, to] = [refFile(fromCheckpointRef), refFile(toCheckpointRef)];
      if (yield* fileSystem.exists(to)) return true;
      if (!(yield* fileSystem.exists(from))) return false;
      yield* fileSystem.makeDirectory(path.dirname(to), { recursive: true });
      yield* fileSystem.copyFile(from, to);
      return true;
    },
    (effect, { cwd }) => effect.pipe(stored("WorkingCopyCheckpoints.copyCheckpointRef", cwd)),
  );

  return {
    captureCheckpoint,
    diffCheckpoints,
    hasCheckpointRef,
    copyCheckpointRef,
    deleteCheckpointRefs: ({ cwd, checkpointRefs }) =>
      Effect.forEach(checkpointRefs, (ref) => fileSystem.remove(refFile(ref), { force: true }), {
        discard: true,
      }).pipe(stored("WorkingCopyCheckpoints.deleteCheckpointRefs", cwd)),
    // An update is already left out of the comparison.
    listAuthoredPaths: () => Effect.succeed(null),
    copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
    resolveCleanHead: () => Effect.succeed(null),
    captureHeadCheckpoint: () => unsupported("WorkingCopyCheckpoints.captureHeadCheckpoint"),
    // Files are restored only in a thread's own worktree, which SVN does not have.
    restoreCheckpoint: () => unsupported("WorkingCopyCheckpoints.restoreCheckpoint"),
    saveIndex: () => Effect.succeed(Effect.void),
  } satisfies VcsCheckpointOps as VcsCheckpointOps;
});
