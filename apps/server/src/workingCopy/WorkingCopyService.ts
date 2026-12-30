import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { VcsListRefsInput, VcsListRefsResult } from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { VcsRepositoryDetectionError } from "@t3tools/contracts/vcs";
import {
  withoutConflictLeftovers,
  WorkingCopyActionError,
  type WorkingCopyCommitInput,
  type WorkingCopyCommitResult,
  type WorkingCopyError,
  type WorkingCopyFileDiffInput,
  type WorkingCopyLineCounts,
  type WorkingCopyLineCountsInput,
  type WorkingCopyFileDiffResult,
  type WorkingCopyLogInput,
  type WorkingCopyLogResult,
  type WorkingCopyPathsInput,
  type WorkingCopyProviderInput,
  type WorkingCopyProviderResult,
  type WorkingCopyResolveInput,
  type WorkingCopyRevisionDiffInput,
  type WorkingCopyRevisionFilesInput,
  type WorkingCopyRevisionFilesResult,
  type WorkingCopySetChangelistInput,
  type WorkingCopyAbortMergeInput,
  type WorkingCopyCreateStashInput,
  type WorkingCopyLockInput,
  type WorkingCopySetStagedInput,
  type WorkingCopyStashesInput,
  type WorkingCopyStashesResult,
  type WorkingCopyStatusInput,
  type WorkingCopyStatusResult,
  type WorkingCopyUpdateInput,
  type WorkingCopyUpdateResult,
  type WorkingCopyStashActionInput,
  type WorkingCopyStashActionResult,
} from "@t3tools/contracts/workingCopy";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import { formatCommitMessage, parseCustomCommitMessage } from "../git/GitManager.ts";
import type { VcsCheckpointOps } from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import {
  planSvnCommit,
  splitByLength,
  splitSvnTargets,
  svnFailureDetail,
  svnLockHolder,
  svnTarget,
  svnUrlAt,
} from "./svnCommands.ts";
import {
  parseSvnFileDiff,
  parseSvnInfo,
  parseSvnLog,
  parseSvnLogFiles,
  parseSvnMergeLog,
  parseSvnMergeSources,
  parseSvnStatus,
  splitSvnDiff,
  wholeFilePatch,
  type SvnStatusEntry,
} from "./svnOutput.ts";
import { makeGitWorkingCopy } from "./GitWorkingCopy.ts";
import { incomingRevisions } from "./svnIncoming.ts";
import { svnBranchLabel, svnLogResult, svnSideLines } from "./svnGraph.ts";
import {
  comparedStatus,
  nearestStatus,
  renamedFiles,
  reviewFileOf,
  type SvnReviewFile,
  wholeReviewFile,
} from "./svnReview.ts";
import { makeWorkingCopyBranches } from "./WorkingCopyBranches.ts";
import { makeWorkingCopyCheckpoints } from "./WorkingCopyCheckpoints.ts";
import { makeCommitMessageGenerator } from "./WorkingCopyCommitMessage.ts";

// The list is read by a person; past this the count tells more than the rows.
const MAX_ENTRIES = 2_000;
const STATUS_MAX_OUTPUT_BYTES = 32_000_000;
const VERBOSE_STATUS_MAX_BYTES = 96_000_000;
const DIFF_MAX_BYTES = 1_000_000;
// A status walks the whole working copy, which on a cold disk takes a while for game projects.
const STATUS_TIMEOUT_MS = 180_000;
// Game assets make an update or a commit move gigabytes.
const TRANSFER_TIMEOUT_MS = 6 * 60 * 60_000;
// The generated message reads only the start of the patch, so more files would not reach it.
const MAX_MESSAGE_FILES = 60;
const MAX_LINE_ORIGINS = 50;
const MERGE_LOG_TIMEOUT = "10 seconds";
const MAX_REVISIONS = 1_000;
const MAX_REVIEW_COMMITS = 100;
const REVISION_DIFF_MAX_BYTES = 16_000_000;
const MAX_RANGE_REVIEWS = 4;

/** svn stops a whole diff at the first file that is not on disk. */
const isDiffable = ({ status }: SvnStatusEntry) =>
  status !== "unversioned" &&
  status !== "unchanged" &&
  status !== "missing" &&
  status !== "obstructed" &&
  status !== "incomplete";

const NO_CONTENT = { patch: "", truncated: false, properties: null } as const;

export class WorkingCopyService extends Context.Service<
  WorkingCopyService,
  {
    readonly getStatus: (
      input: WorkingCopyStatusInput,
    ) => Effect.Effect<WorkingCopyStatusResult, WorkingCopyError>;
    readonly getFileDiff: (
      input: WorkingCopyFileDiffInput,
    ) => Effect.Effect<WorkingCopyFileDiffResult, WorkingCopyError>;
    /** The changed lines of every file, for totals. */
    readonly getLineCounts: (
      input: WorkingCopyLineCountsInput,
    ) => Effect.Effect<WorkingCopyLineCounts, WorkingCopyError>;
    /** Brings the folder to the newest revision. Changes that clash are left in conflict. */
    readonly update: (
      input: WorkingCopyUpdateInput,
    ) => Effect.Effect<WorkingCopyUpdateResult, WorkingCopyError>;
    /** Commits the listed entries, first adding new files and deleting missing ones as Git does. */
    readonly commit: (
      input: WorkingCopyCommitInput,
    ) => Effect.Effect<WorkingCopyCommitResult, WorkingCopyError>;
    readonly add: (input: WorkingCopyPathsInput) => Effect.Effect<void, WorkingCopyError>;
    readonly revert: (input: WorkingCopyPathsInput) => Effect.Effect<void, WorkingCopyError>;
    readonly resolve: (input: WorkingCopyResolveInput) => Effect.Effect<void, WorkingCopyError>;
    readonly lock: (input: WorkingCopyLockInput) => Effect.Effect<void, WorkingCopyError>;
    readonly unlock: (input: WorkingCopyPathsInput) => Effect.Effect<void, WorkingCopyError>;
    readonly setChangelist: (
      input: WorkingCopySetChangelistInput,
    ) => Effect.Effect<void, WorkingCopyError>;
    /** Git's alone: SVN has no index. */
    readonly setStaged: (input: WorkingCopySetStagedInput) => Effect.Effect<void, WorkingCopyError>;
    /** Git's alone: SVN keeps no merge open. */
    readonly abortMerge: (
      input: WorkingCopyAbortMergeInput,
    ) => Effect.Effect<void, WorkingCopyError>;
    /** Git's alone, as are the two below: SVN's shelves are an experiment. */
    readonly getStashes: (
      input: WorkingCopyStashesInput,
    ) => Effect.Effect<WorkingCopyStashesResult, WorkingCopyError>;
    readonly createStash: (
      input: WorkingCopyCreateStashInput,
    ) => Effect.Effect<void, WorkingCopyError>;
    readonly stashAction: (
      input: WorkingCopyStashActionInput,
    ) => Effect.Effect<WorkingCopyStashActionResult, WorkingCopyError>;
    /** Whether SVN owns the folder, without running its client. */
    readonly getProvider: (
      input: WorkingCopyProviderInput,
    ) => Effect.Effect<WorkingCopyProviderResult, WorkingCopyError>;
    /** The newest revisions in the repository, even those the working copy does not have yet. */
    readonly getLog: (
      input: WorkingCopyLogInput,
    ) => Effect.Effect<WorkingCopyLogResult, WorkingCopyError>;
    readonly getRevisionFiles: (
      input: WorkingCopyRevisionFilesInput,
    ) => Effect.Effect<WorkingCopyRevisionFilesResult, WorkingCopyError>;
    readonly getRevisionDiff: (
      input: WorkingCopyRevisionDiffInput,
    ) => Effect.Effect<WorkingCopyFileDiffResult, WorkingCopyError>;
    /** The file svn rewrites when it switches the folder; null when SVN does not own it. */
    readonly databasePath: (cwd: string) => Effect.Effect<string | null>;
    /** What the folder's turns are compared by; null when SVN does not own it. */
    readonly checkpoints: (cwd: string) => Effect.Effect<VcsCheckpointOps | null>;
    /** Null when SVN does not own the folder, or its repository has no usual layout. */
    readonly currentBranch: (
      cwd: string,
    ) => Effect.Effect<
      { readonly name: string; readonly isDefault: boolean } | null,
      WorkingCopyError
    >;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult | null, WorkingCopyError>;
    /** Moves the whole checkout, unless that would clash with its local changes. */
    readonly switchBranch: (input: {
      readonly cwd: string;
      readonly name: string;
    }) => Effect.Effect<string, WorkingCopyError>;
    /** Commits the new branch to the repository, from what the working copy has. */
    readonly createBranch: (input: {
      readonly cwd: string;
      readonly name: string;
      readonly andSwitch: boolean;
    }) => Effect.Effect<string, WorkingCopyError>;
    /** The Diff tab's comparison, or null when SVN does not own the folder. */
    readonly getReviewSources: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReadonlyArray<ReviewDiffPreviewSource> | null, WorkingCopyError>;
    /** Null when SVN does not own the folder. */
    readonly getReviewCommits: (
      cwd: string,
    ) => Effect.Effect<ReviewBranchCommitsResult | null, WorkingCopyError>;
    /** Null when SVN does not own the folder. */
    readonly getReviewFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult | null, WorkingCopyError>;
  }
>()("t3/workingCopy/WorkingCopyService") {}

type BranchBase = NonNullable<
  Effect.Success<
    ReturnType<Effect.Success<ReturnType<typeof makeWorkingCopyBranches>>["comparisonBase"]>
  >
>;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const generateCommitMessage = yield* makeCommitMessageGenerator;
  const serviceScope = yield* Effect.scope;
  const digest = yield* Digest.Digest;

  const detectionError = (operation: string, cwd: string, detail: string) => (cause?: unknown) =>
    new VcsRepositoryDetectionError({ operation, cwd, detail, ...(cause ? { cause } : {}) });

  const requireWorkspace = Effect.fn("WorkingCopyService.requireWorkspace")(function* (
    operation: string,
    cwd: string,
  ) {
    const [folder, workspaceRoot] = yield* Effect.all([
      fileSystem.realPath(path.resolve(cwd)),
      fileSystem.realPath(path.resolve(config.cwd)),
    ]).pipe(Effect.mapError(detectionError(operation, cwd, "The folder could not be opened.")));
    if (
      !KnownWorkspaces.isWithinRoot(path, folder, workspaceRoot) &&
      !(yield* knownWorkspaces.contains(folder))
    ) {
      return yield* detectionError(operation, cwd, "The folder belongs to no project.")();
    }
    return folder;
  });

  // The nearest repository wins, so a Git checkout inside a working copy is not reported as SVN.
  const findCheckout = Effect.fn("WorkingCopyService.findCheckout")(function* (cwd: string) {
    for (let folder = cwd; ; folder = path.dirname(folder)) {
      const has = (name: string) =>
        fileSystem.exists(path.join(folder, name)).pipe(Effect.orElseSucceed(() => false));
      if (yield* has(".svn")) return folder;
      if ((yield* has(".git")) || path.dirname(folder) === folder) return null;
    }
  });
  const isSvnFolder = (cwd: string) =>
    findCheckout(cwd).pipe(Effect.map((checkout) => checkout !== null));

  const databasePath: WorkingCopyService["Service"]["databasePath"] = (cwd) =>
    findCheckout(path.resolve(cwd)).pipe(
      Effect.map((checkout) => (checkout === null ? null : path.join(checkout, ".svn", "wc.db"))),
    );

  const isDirectory = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const actionError = (operation: string, cwd: string, detail: string) => (cause?: unknown) =>
    new WorkingCopyActionError({ operation, cwd, detail, ...(cause ? { cause } : {}) });

  const readNewFile = Effect.fn("WorkingCopyService.readNewFile")(function* (
    target: string,
    relativePath: string,
  ) {
    const { size } = yield* fileSystem.stat(target);
    if (Number(size) > DIFF_MAX_BYTES) return { content: "too-large", ...NO_CONTENT } as const;
    const bytes = yield* fileSystem.readFile(target);
    if (bytes.includes(0)) return { content: "binary", ...NO_CONTENT } as const;
    const patch = wholeFilePatch(relativePath, new TextDecoder().decode(bytes));
    return { ...NO_CONTENT, content: patch === "" ? "unchanged" : "text", patch } as const;
  });

  const gitFolder = yield* makeGitWorkingCopy({ actionError, generateCommitMessage, readNewFile });

  const getStatus: WorkingCopyService["Service"]["getStatus"] = Effect.fn(
    "WorkingCopyService.getStatus",
  )(function* (input) {
    const operation = "WorkingCopyService.getStatus";
    yield* requireWorkspace(operation, input.cwd);
    if (yield* gitFolder.owns(input.cwd)) {
      return { workingCopy: yield* gitFolder.getStatus(input.cwd) };
    }
    if (!(yield* isSvnFolder(path.resolve(input.cwd)))) return { workingCopy: null };
    const run = (args: ReadonlyArray<string>) =>
      vcsProcess.run({
        operation,
        command: "svn",
        args: [...args, "--xml", "--non-interactive"],
        cwd: input.cwd,
        timeoutMs: STATUS_TIMEOUT_MS,
        maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
        outputMode: "error",
      });
    const [status, info] = yield* Effect.all([run(["status"]), run(["info"])], {
      concurrency: 2,
    });
    const found = parseSvnStatus(status.stdout, platform === "win32");
    const { location, revision } = parseSvnInfo(info.stdout);
    const entries = yield* Effect.forEach(
      found.slice(0, MAX_ENTRIES),
      (entry) =>
        isDirectory(path.join(input.cwd, entry.path)).pipe(
          Effect.map((directory) => ({
            ...entry,
            kind: directory ? ("directory" as const) : ("file" as const),
            staged: false,
          })),
        ),
      { concurrency: 16 },
    );
    return {
      workingCopy: {
        provider: "svn",
        location,
        revision,
        ahead: null,
        behind: null,
        merging: false,
        entries,
        totalEntries: found.length,
      },
    };
  });

  const getFileDiff: WorkingCopyService["Service"]["getFileDiff"] = Effect.fn(
    "WorkingCopyService.getFileDiff",
  )(function* (input) {
    const operation = "WorkingCopyService.getFileDiff";
    const root = yield* requireWorkspace(operation, input.cwd);
    if (yield* gitFolder.owns(root)) return yield* gitFolder.getFileDiff(root, input);
    const target = path.resolve(root, input.path);
    const outside = detectionError(operation, input.cwd, "The file is outside the project.");
    if (!KnownWorkspaces.isWithinRoot(path, target, root)) return yield* outside();
    const relativePath = path.relative(root, target).replaceAll(path.sep, "/");

    const diff = yield* vcsProcess.run({
      operation,
      command: "svn",
      // The internal diff ignores a diff program set in the user's own SVN configuration.
      args: [
        "diff",
        "--internal-diff",
        "--depth",
        "empty",
        "--non-interactive",
        "--",
        relativePath,
      ],
      cwd: root,
      maxOutputBytes: DIFF_MAX_BYTES,
      allowNonZeroExit: true,
    });
    const directory = yield* isDirectory(target);
    if (diff.exitCode !== 0) {
      // svn has nothing to compare an unversioned file with, so it is shown as all new.
      if (directory) return { content: "directory", ...NO_CONTENT };
      const real = yield* fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => null));
      if (real === null) return { content: "missing", ...NO_CONTENT };
      if (!KnownWorkspaces.isWithinRoot(path, real, root)) return yield* outside();
      return yield* readNewFile(real, relativePath).pipe(
        Effect.mapError(detectionError(operation, input.cwd, "The file could not be read.")),
      );
    }
    const { patch, properties, binary } = parseSvnFileDiff(diff.stdout, relativePath);
    const exists =
      directory || (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true)));
    return {
      content:
        patch !== ""
          ? "text"
          : diff.stdoutTruncated
            ? "too-large"
            : binary
              ? "binary"
              : directory
                ? "directory"
                : exists
                  ? "unchanged"
                  : "missing",
      patch,
      truncated: diff.stdoutTruncated,
      properties,
    };
  });

  /** What the working copy changed in the listed paths, by file. */
  const diffPaths = Effect.fn("WorkingCopyService.diffPaths")(function* (
    operation: string,
    cwd: string,
    entries: ReadonlyArray<SvnStatusEntry>,
    options: ReadonlyArray<string> = [],
  ) {
    // svn diff knows a single working copy, and gives up at the first path of an external.
    const folders = Map.groupBy(entries, (entry) => entry.external ?? "");
    const chunks = Array.from(folders, ([folder, inside]) =>
      splitByLength(
        inside.map(({ path: name }) =>
          folder === "" ? name : name === folder ? "." : name.slice(folder.length + 1),
        ),
      ).map((paths) => ({ folder, paths })),
    ).flat();
    const diffs = yield* Effect.forEach(
      chunks,
      ({ folder, paths }) =>
        vcsProcess.run({
          operation,
          command: "svn",
          args: [
            "diff",
            "--internal-diff",
            "--depth",
            "empty",
            "--non-interactive",
            ...options,
            "--",
            ...paths.map(svnTarget),
          ],
          cwd: path.join(cwd, folder),
          timeoutMs: STATUS_TIMEOUT_MS,
          maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
          allowNonZeroExit: true,
        }),
      { concurrency: 2 },
    );
    return {
      sections: new Map(
        diffs.flatMap((diff, index) => {
          const { folder, paths } = chunks[index]!;
          return Array.from(
            splitSvnDiff(diff.stdout, paths),
            ([name, section]) =>
              [
                folder === "" ? name : name === "." ? folder : `${folder}/${name}`,
                section,
              ] as const,
          );
        }),
      ),
      truncated: diffs.some((diff) => diff.stdoutTruncated || diff.exitCode !== 0),
    };
  });

  const getLineCounts: WorkingCopyService["Service"]["getLineCounts"] = Effect.fn(
    "WorkingCopyService.getLineCounts",
  )(function* (input) {
    const operation = "WorkingCopyService.getLineCounts";
    const cwd = yield* requireWorkspace(operation, input.cwd);
    if (!(yield* isSvnFolder(path.resolve(input.cwd)))) return { files: [], truncated: false };
    const entries = yield* readEntries(operation, cwd);
    const { sections, truncated } = yield* diffPaths(operation, cwd, entries.filter(isDiffable));
    const unversioned = entries.filter((entry) => entry.status === "unversioned");
    const counted = yield* Effect.forEach(
      unversioned.slice(0, MAX_MESSAGE_FILES),
      Effect.fnUntraced(function* (entry) {
        const names = yield* listNewFiles(cwd, entry.path);
        const lines = yield* Effect.forEach(names, (name) =>
          readNewFile(path.join(cwd, name), name).pipe(
            Effect.map((file) => ({
              tooLarge: file.content === "too-large",
              additions:
                splitSvnDiff(`Index: ${name}\n${file.patch}`, [name]).get(name)?.additions ?? 0,
            })),
            Effect.orElseSucceed(() => ({ tooLarge: false, additions: 0 })),
          ),
        );
        return {
          path: entry.path,
          additions: lines.reduce((sum, file) => sum + file.additions, 0),
          deletions: 0,
          truncated: names.length >= MAX_MESSAGE_FILES || lines.some((file) => file.tooLarge),
        };
      }),
    );
    return {
      files: [
        ...Array.from(sections, ([name, { additions, deletions }]) => ({
          path: name,
          additions,
          deletions,
        })).filter((file) => file.additions > 0 || file.deletions > 0),
        ...counted
          .filter((file) => file.additions > 0)
          .map(({ truncated: _truncated, ...file }) => file),
      ],
      truncated:
        truncated ||
        counted.some((file) => file.truncated) ||
        unversioned.length > MAX_MESSAGE_FILES,
    };
  });

  // Killing svn halfway leaves the working copy locked, so a client that disconnects does not.
  const toCompletion = <A, E, R>(action: Effect.Effect<A, E, R>) =>
    action.pipe(Effect.forkIn(serviceScope), Effect.flatMap(Fiber.join));

  const requireSvnFolder = Effect.fn("WorkingCopyService.requireSvnFolder")(function* (
    operation: string,
    cwd: string,
  ) {
    const folder = yield* requireWorkspace(operation, cwd);
    if (!(yield* isSvnFolder(path.resolve(cwd)))) {
      return yield* actionError(operation, cwd, "This folder is not an SVN working copy.")();
    }
    return folder;
  });

  const runSvn = Effect.fn("WorkingCopyService.runSvn")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly paths?: ReadonlyArray<string>;
    /** For the commands that take no list of paths. */
    readonly target?: string;
    readonly targets?: ReadonlyArray<string>;
    readonly stdin?: string;
    readonly maxOutputBytes?: number;
  }) {
    const { operation, cwd } = input;
    const output = yield* Effect.scoped(
      Effect.gen(function* () {
        const targets = splitSvnTargets(input.paths ?? []);
        const plain = [
          ...targets.args,
          ...(input.targets ?? []),
          ...(input.target === undefined ? [] : [input.target]),
        ];
        let targetArgs = plain.length === 0 ? [] : ["--", ...plain];
        if (targets.file !== "") {
          const file = yield* fileSystem.makeTempFileScoped({ prefix: "t3code-svn-targets-" });
          yield* fileSystem.writeFileString(file, targets.file);
          targetArgs = ["--targets", file, ...targetArgs];
        }
        return yield* vcsProcess.run({
          operation,
          command: "svn",
          args: [...input.args, "--non-interactive", ...targetArgs],
          cwd,
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
          timeoutMs: TRANSFER_TIMEOUT_MS,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
          outputMode: "truncate",
          allowNonZeroExit: true,
        });
      }),
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            actionError(operation, cwd, "The list of files could not be written.")(cause),
          ),
      }),
    );
    if (output.exitCode !== 0) {
      const lockedBy = svnLockHolder(output.stderr);
      return yield* new WorkingCopyActionError({
        operation,
        cwd,
        detail: svnFailureDetail(output.stderr),
        ...(lockedBy === null ? {} : { lockedBy }),
      });
    }
    return output;
  });

  const readEntries = Effect.fn("WorkingCopyService.readEntries")(function* (
    operation: string,
    cwd: string,
  ) {
    const status = yield* vcsProcess.run({
      operation,
      command: "svn",
      args: ["status", "--xml", "--non-interactive"],
      cwd,
      timeoutMs: STATUS_TIMEOUT_MS,
      maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
      outputMode: "error",
    });
    return parseSvnStatus(status.stdout, platform === "win32");
  });

  const readInfo = Effect.fn("WorkingCopyService.readInfo")(function* (
    operation: string,
    cwd: string,
    target = ".",
  ) {
    const info = yield* vcsProcess.run({
      operation,
      command: "svn",
      args: ["info", "--xml", "--non-interactive", "--", target],
      cwd,
    });
    return parseSvnInfo(info.stdout);
  });

  const branches = yield* makeWorkingCopyBranches({ runSvn, readInfo, readEntries, actionError });

  const currentBranch: WorkingCopyService["Service"]["currentBranch"] = Effect.fn(
    "WorkingCopyService.currentBranch",
  )(function* (rawCwd) {
    if (!(yield* isSvnFolder(path.resolve(rawCwd)))) return null;
    const cwd = yield* fileSystem
      .realPath(rawCwd)
      .pipe(
        Effect.mapError(
          detectionError("WorkingCopyService.currentBranch", rawCwd, "The folder is gone."),
        ),
      );
    return yield* branches.currentBranch(cwd);
  });

  const listRefs: WorkingCopyService["Service"]["listRefs"] = Effect.fn(
    "WorkingCopyService.listRefs",
  )(function* (input) {
    if (!(yield* isSvnFolder(path.resolve(input.cwd)))) return null;
    return yield* branches.listRefs(
      yield* requireWorkspace("WorkingCopyService.listRefs", input.cwd),
      input,
    );
  });

  const switchBranch: WorkingCopyService["Service"]["switchBranch"] = Effect.fn(
    "WorkingCopyService.switchBranch",
  )(function* ({ cwd, name }) {
    const folder = yield* requireSvnFolder("WorkingCopyService.switchBranch", cwd);
    return yield* branches.switchTo(folder, name);
  }, toCompletion);

  const createBranch: WorkingCopyService["Service"]["createBranch"] = Effect.fn(
    "WorkingCopyService.createBranch",
  )(function* ({ cwd, name, andSwitch }) {
    const folder = yield* requireSvnFolder("WorkingCopyService.createBranch", cwd);
    return yield* branches.create(folder, name, andSwitch);
  }, toCompletion);

  /** The listed entries as they are now, which also keeps every path inside the working copy. */
  const readSelected = Effect.fn("WorkingCopyService.readSelected")(function* (
    operation: string,
    input: WorkingCopyPathsInput,
  ) {
    const entries = yield* readEntries(operation, input.cwd);
    const paths = new Set(input.paths);
    return { entries, selected: entries.filter((entry) => paths.has(entry.path)) };
  });

  const update: WorkingCopyService["Service"]["update"] = Effect.fn("WorkingCopyService.update")(
    function* (input) {
      const operation = "WorkingCopyService.update";
      const folder = yield* requireWorkspace(operation, input.cwd);
      if (yield* gitFolder.owns(folder)) return yield* gitFolder.pull(folder);
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const output = yield* runSvn({ operation, cwd, args: ["update", "--accept", "postpone"] });
      const [{ revision }, entries] = yield* Effect.all([
        readInfo(operation, cwd),
        readEntries(operation, cwd),
      ]);
      const upToDate =
        !output.stdoutTruncated &&
        /^At revision /m.test(output.stdout) &&
        !/^(?:Updated|Restored) /m.test(output.stdout);
      return {
        status: upToDate ? ("already_up_to_date" as const) : ("updated" as const),
        revision,
        conflicts: entries.filter((entry) => entry.status === "conflicted").length,
      };
    },
    toCompletion,
  );

  /** The first files under a path svn does not track, which its status names by the folder alone. */
  const listNewFiles = Effect.fn("WorkingCopyService.listNewFiles")(function* (
    cwd: string,
    entryPath: string,
    limit = MAX_MESSAGE_FILES,
  ) {
    const files: string[] = [];
    const pending = [entryPath];
    for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
      const target = next;
      if (files.length >= limit) break;
      if (!(yield* isDirectory(path.join(cwd, target)))) {
        files.push(target);
        continue;
      }
      const names = yield* fileSystem
        .readDirectory(path.join(cwd, target))
        .pipe(Effect.orElseSucceed(() => []));
      pending.push(...names.map((name) => `${target}/${name}`));
    }
    return files;
  });

  const checkpointOps = yield* makeWorkingCopyCheckpoints(listNewFiles);
  const checkpoints: WorkingCopyService["Service"]["checkpoints"] = (cwd) =>
    isSvnFolder(path.resolve(cwd)).pipe(Effect.map((isSvn) => (isSvn ? checkpointOps : null)));

  const describeChanges = Effect.fn("WorkingCopyService.describeChanges")(function* (
    operation: string,
    cwd: string,
    entries: ReadonlyArray<SvnStatusEntry>,
  ) {
    const described = entries.slice(0, MAX_MESSAGE_FILES);
    const versioned = described.filter(isDiffable);
    const { sections } = yield* diffPaths(operation, cwd, versioned);
    const diff = Array.from(sections.values(), ({ text }) => text)
      .join("\n")
      .slice(0, DIFF_MAX_BYTES);
    const newFiles = (yield* Effect.forEach(
      described.filter((entry) => entry.status === "unversioned"),
      (entry) => listNewFiles(cwd, entry.path),
    ))
      .flat()
      .slice(0, MAX_MESSAGE_FILES);
    const added = yield* Effect.forEach(newFiles, (file) =>
      readNewFile(path.join(cwd, file), file).pipe(
        Effect.map((content) => content.patch),
        Effect.orElseSucceed(() => ""),
      ),
    );
    return {
      summary: [
        ...entries
          .filter((entry) => entry.status !== "unversioned")
          .map((entry) => `${entry.status}\t${entry.path}`),
        ...newFiles.map((file) => `added\t${file}`),
      ].join("\n"),
      patch: [diff, ...added].join("\n"),
    };
  });

  const recentSubjects = (operation: string, cwd: string) =>
    vcsProcess
      .run({
        operation,
        command: "svn",
        // Without a range the log ends where the folder was last updated.
        args: ["log", "--revision", "HEAD:1", "--limit", "20", "--xml", "--non-interactive"],
        cwd,
      })
      .pipe(
        Effect.map((output) =>
          parseSvnLog(output.stdout)
            .map((entry) => entry.message.split("\n")[0]!.trim())
            .filter((subject) => subject !== ""),
        ),
        Effect.orElseSucceed(() => []),
      );

  const commit: WorkingCopyService["Service"]["commit"] = Effect.fn("WorkingCopyService.commit")(
    function* (input) {
      const operation = "WorkingCopyService.commit";
      const folder = yield* requireWorkspace(operation, input.cwd);
      if (yield* gitFolder.owns(folder)) return yield* gitFolder.commit(folder, input);
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const { entries, selected: listed } = yield* readSelected(operation, {
        cwd,
        paths: input.paths,
      });
      const selected = listed.filter((entry) => entry.status !== "unchanged");
      if (selected.length === 0) return { status: "skipped_no_changes" } as const;
      const conflicted = selected.find((entry) => entry.status === "conflicted");
      if (conflicted) {
        const detail = `${conflicted.path} is in conflict. Resolve it, then commit.`;
        return yield* actionError(operation, cwd, detail)();
      }

      const custom = parseCustomCommitMessage(input.message ?? "");
      const { subject, message } = custom
        ? { subject: custom.subject, message: formatCommitMessage(custom.subject, custom.body) }
        : yield* generateCommitMessage({
            cwd,
            location: (yield* readInfo(operation, cwd)).location,
            ...(yield* describeChanges(operation, cwd, selected)),
            recentSubjects: recentSubjects(operation, cwd),
          }).pipe(
            Effect.mapError(
              actionError(operation, cwd, "The commit message could not be generated. Write one."),
            ),
          );

      const pathsOf = (status: SvnStatusEntry["status"]) =>
        selected.filter((entry) => entry.status === status).map((entry) => entry.path);
      const added = pathsOf("unversioned");
      const missing = pathsOf("missing");
      if (added.length > 0) yield* runSvn({ operation, cwd, args: ["add"], paths: added });
      if (missing.length > 0) yield* runSvn({ operation, cwd, args: ["delete"], paths: missing });
      const groups = planSvnCommit(
        added.length + missing.length === 0 ? entries : yield* readEntries(operation, cwd),
        new Set(selected.map((entry) => entry.path)),
        new Set(added),
      );
      if (groups.length === 0) return { status: "skipped_no_changes" } as const;

      const revisions: string[] = [];
      for (const paths of groups) {
        const output = yield* runSvn({
          operation,
          cwd,
          // Without this depth a folder with changed properties takes unselected files along.
          args: ["commit", "--depth", "empty", "--encoding", "UTF-8", "--file", "-"],
          paths,
          stdin: message,
        }).pipe(
          Effect.mapError((error) =>
            revisions.length > 0 && error._tag === "WorkingCopyActionError"
              ? actionError(
                  operation,
                  cwd,
                  `r${revisions.join(", r")} was committed, but the rest was not. ${error.detail}`,
                )(error)
              : error,
          ),
        );
        const revision = /^Committed revision (\d+)/m.exec(output.stdout)?.[1];
        if (revision) revisions.push(revision);
      }
      return { status: "created", revisions, subject } as const;
    },
    toCompletion,
  );

  const add: WorkingCopyService["Service"]["add"] = Effect.fn("WorkingCopyService.add")(function* (
    input,
  ) {
    const operation = "WorkingCopyService.add";
    const folder = yield* requireWorkspace(operation, input.cwd);
    if (yield* gitFolder.owns(folder)) return yield* gitFolder.setStaged(folder, input.paths, true);
    const cwd = yield* requireSvnFolder(operation, input.cwd);
    const { selected } = yield* readSelected(operation, { cwd, paths: input.paths });
    const paths = selected
      .filter((entry) => entry.status === "unversioned")
      .map((entry) => entry.path);
    if (paths.length > 0) yield* runSvn({ operation, cwd, args: ["add"], paths });
  }, toCompletion);

  const revert: WorkingCopyService["Service"]["revert"] = Effect.fn("WorkingCopyService.revert")(
    function* (input) {
      const operation = "WorkingCopyService.revert";
      const folder = yield* requireWorkspace(operation, input.cwd);
      if (yield* gitFolder.owns(folder)) return yield* gitFolder.discard(folder, input.paths);
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const { selected } = yield* readSelected(operation, { cwd, paths: input.paths });
      const whole = new Set<string>();
      const alone = new Set<string>();
      for (const entry of selected) {
        if (entry.status === "unversioned" || entry.status === "unchanged") continue;
        // svn restores or forgets a folder only with what it holds; a changed one stands alone.
        const paths = entry.status === "modified" || entry.status === "conflicted" ? alone : whole;
        paths.add(entry.path);
        if (entry.movedFrom !== null) whole.add(entry.movedFrom);
        if (entry.movedTo !== null) whole.add(entry.movedTo);
      }
      for (const [depth, paths] of [
        ["infinity", whole],
        ["empty", alone],
      ] as const) {
        if (paths.size === 0) continue;
        yield* runSvn({ operation, cwd, args: ["revert", "--depth", depth], paths: [...paths] });
      }
    },
    toCompletion,
  );

  /** Unlike an entry of the status, any file of the working copy can be locked or looked up. */
  const requireInside = Effect.fn("WorkingCopyService.requireInside")(function* (
    operation: string,
    cwd: string,
    paths: ReadonlyArray<string>,
  ) {
    if (!paths.every((name) => KnownWorkspaces.isWithinRoot(path, path.resolve(cwd, name), cwd))) {
      return yield* actionError(operation, cwd, "The file is outside the project.")();
    }
    return paths;
  });

  const resolve: WorkingCopyService["Service"]["resolve"] = Effect.fn("WorkingCopyService.resolve")(
    function* (input) {
      const operation = "WorkingCopyService.resolve";
      const folder = yield* requireWorkspace(operation, input.cwd);
      if (yield* gitFolder.owns(folder))
        return yield* gitFolder.resolve(folder, input.paths, input.resolution);
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const { selected } = yield* readSelected(operation, { cwd, paths: input.paths });
      const conflicted = selected.filter((entry) => entry.status === "conflicted");
      const accept = { mine: "mine-full", theirs: "theirs-full", current: "working" }[
        input.resolution
      ];
      if (conflicted.length === 0) return;
      yield* runSvn({
        operation,
        cwd,
        args: ["resolve", "--depth", "empty", "--accept", accept],
        paths: conflicted.map((entry) => entry.path),
      });
    },
    toCompletion,
  );

  const lock: WorkingCopyService["Service"]["lock"] = Effect.fn("WorkingCopyService.lock")(
    function* (input) {
      const operation = "WorkingCopyService.lock";
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const paths = yield* requireInside(operation, cwd, input.paths);
      // One by one: svn takes files of a single repository, and externals have their own.
      yield* Effect.forEach(
        paths,
        (name) =>
          runSvn({
            operation,
            cwd,
            args: input.force === true ? ["lock", "--force"] : ["lock"],
            paths: [name],
          }),
        { discard: true },
      );
    },
    toCompletion,
  );

  const unlock: WorkingCopyService["Service"]["unlock"] = Effect.fn("WorkingCopyService.unlock")(
    function* (input) {
      const operation = "WorkingCopyService.unlock";
      const cwd = yield* requireSvnFolder(operation, input.cwd);
      const paths = yield* requireInside(operation, cwd, input.paths);
      yield* Effect.forEach(
        paths,
        (name) => runSvn({ operation, cwd, args: ["unlock"], paths: [name] }),
        { discard: true },
      );
    },
    toCompletion,
  );

  const setChangelist: WorkingCopyService["Service"]["setChangelist"] = Effect.fn(
    "WorkingCopyService.setChangelist",
  )(function* (input) {
    const operation = "WorkingCopyService.setChangelist";
    const cwd = yield* requireSvnFolder(operation, input.cwd);
    const paths = yield* requireInside(operation, cwd, input.paths);
    const name = input.changelist?.trim() ?? null;
    if (paths.length === 0) return;
    // svn would read it as an option.
    if (name?.startsWith("-")) {
      return yield* actionError(operation, cwd, "A changelist's name cannot start with a dash.")();
    }
    yield* runSvn({
      operation,
      cwd,
      args: ["changelist", "--depth", "empty", name ?? "--remove"],
      paths,
    });
  }, toCompletion);

  const setStaged: WorkingCopyService["Service"]["setStaged"] = Effect.fn(
    "WorkingCopyService.setStaged",
  )(function* (input) {
    const folder = yield* requireWorkspace("WorkingCopyService.setStaged", input.cwd);
    if (yield* gitFolder.owns(folder)) {
      yield* gitFolder.setStaged(folder, input.paths, input.staged);
    }
  }, toCompletion);

  const abortMerge: WorkingCopyService["Service"]["abortMerge"] = Effect.fn(
    "WorkingCopyService.abortMerge",
  )(function* (input) {
    const folder = yield* requireWorkspace("WorkingCopyService.abortMerge", input.cwd);
    if (yield* gitFolder.owns(folder)) yield* gitFolder.abortMerge(folder);
  }, toCompletion);

  const getStashes: WorkingCopyService["Service"]["getStashes"] = Effect.fn(
    "WorkingCopyService.getStashes",
  )(function* (input) {
    const folder = yield* requireWorkspace("WorkingCopyService.getStashes", input.cwd);
    return (yield* gitFolder.owns(folder)) ? yield* gitFolder.getStashes(folder) : { stashes: [] };
  });

  const createStash: WorkingCopyService["Service"]["createStash"] = Effect.fn(
    "WorkingCopyService.createStash",
  )(function* (input) {
    const folder = yield* requireWorkspace("WorkingCopyService.createStash", input.cwd);
    if (yield* gitFolder.owns(folder)) yield* gitFolder.createStash(folder, input);
  }, toCompletion);

  const stashAction: WorkingCopyService["Service"]["stashAction"] = Effect.fn(
    "WorkingCopyService.stashAction",
  )(function* (input) {
    const folder = yield* requireWorkspace("WorkingCopyService.stashAction", input.cwd);
    return (yield* gitFolder.owns(folder))
      ? yield* gitFolder.stashAction(folder, input)
      : { conflicts: 0 };
  }, toCompletion);

  const getProvider: WorkingCopyService["Service"]["getProvider"] = Effect.fn(
    "WorkingCopyService.getProvider",
  )(function* (input) {
    yield* requireWorkspace("WorkingCopyService.getProvider", input.cwd);
    return { provider: (yield* isSvnFolder(path.resolve(input.cwd))) ? "svn" : null };
  });

  const historyTarget = Effect.fn("WorkingCopyService.historyTarget")(function* (
    operation: string,
    input: { readonly cwd: string; readonly path?: string },
  ) {
    const cwd = yield* requireSvnFolder(operation, input.cwd);
    const name = input.path ?? ".";
    yield* requireInside(operation, cwd, [name]);
    return { cwd, target: svnTarget(name) };
  });

  const readLog = Effect.fn("WorkingCopyService.readLog")(
    /** `ownOnly` stops where the branch was made. */
    function* (input: WorkingCopyLogInput & { readonly ownOnly?: boolean }) {
      const operation = "WorkingCopyService.readLog";
      const { cwd, target } = yield* historyTarget(operation, input);
      const limit = Math.min(input.limit, MAX_REVISIONS);
      const output = yield* runSvn({
        operation,
        cwd,
        args: [
          "log",
          "--xml",
          ...(input.ownOnly ? ["--stop-on-copy"] : []),
          "--revision",
          "HEAD:1",
          "--limit",
          String(limit + 1),
        ],
        target,
        maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
      });
      const revisions = parseSvnLog(output.stdout);
      return {
        revisions: revisions.slice(0, limit),
        hasMore: revisions.length > limit && limit < MAX_REVISIONS,
      };
    },
  );

  /** Folders whose server took too long to follow merges, which then stay out until a restart. */
  const slowMerges = new Set<string>();

  /** What merges brought into the listed revisions; null when nothing did, or it cannot be read. */
  const readMerges = Effect.fn("WorkingCopyService.readMerges")(
    function* (cwd: string, log: Effect.Success<ReturnType<typeof readLog>>) {
      const operation = "WorkingCopyService.readMerges";
      const newest = log.revisions[0];
      if (newest === undefined || slowMerges.has(cwd)) return null;
      // The working copy knows this by itself, so a folder without merges costs the server nothing.
      const property = yield* runSvn({
        operation,
        cwd,
        args: ["propget", "--xml", "--show-inherited-props", "svn:mergeinfo"],
        target: ".",
      });
      const merges = parseSvnMergeSources(property.stdout);
      if (merges === null) return null;
      const output = yield* runSvn({
        operation,
        cwd,
        args: [
          "log",
          "--xml",
          "--use-merge-history",
          "--revision",
          `${log.revisions.at(-1)!.revision}:${newest.revision}`,
        ],
        target: ".",
        maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
      }).pipe(
        Effect.timeoutOrElse({
          duration: MERGE_LOG_TIMEOUT,
          orElse: () =>
            Effect.sync(() => {
              slowMerges.add(cwd);
              return null;
            }),
        }),
      );
      if (output === null || output.stdoutTruncated) return null;
      const branchOf = (revision: number) =>
        merges.sources.find(({ ranges }) =>
          ranges.some(([first, last]) => first <= revision && revision <= last),
        )?.path;
      const side = svnSideLines(log, parseSvnMergeLog(output.stdout), branchOf);

      // A line's first revision says nothing of the one before it, which may be on another branch.
      const { root, location } = yield* readInfo(operation, cwd);
      const folder = location.replace(/^\^/, "");
      const ownerPath = merges.owner.startsWith(root)
        ? decodeURIComponent(merges.owner.slice(root.length))
        : null;
      const inner =
        ownerPath === null
          ? path.relative(merges.owner, cwd).replaceAll("\\", "/")
          : folder.slice(ownerPath.length).replace(/^\//, "");
      const ends = side.lines
        .filter((line) => line.next === null)
        .map((line) => line.revisions.at(-1)!.revision)
        .slice(0, MAX_LINE_ORIGINS);
      const origins = yield* Effect.forEach(
        ends,
        (revision) => {
          const source = branchOf(revision);
          if (source === undefined) return Effect.succeed([]);
          return runSvn({
            operation,
            cwd,
            args: ["log", "--xml", "--revision", `${revision}:1`, "--limit", "2"],
            target: svnUrlAt(root, [source, inner].filter(Boolean).join("/"), revision),
          }).pipe(
            Effect.map(({ stdout }) => {
              const before = parseSvnLog(stdout).find((entry) => entry.revision < revision);
              return before === undefined ? [] : [[revision, before.revision] as const];
            }),
            Effect.orElseSucceed(() => []),
          );
        },
        { concurrency: 4 },
      );
      return { side, origins: new Map(origins.flat()) };
    },
    Effect.orElseSucceed(() => null),
  );

  const getLog: WorkingCopyService["Service"]["getLog"] = Effect.fn("WorkingCopyService.getLog")(
    function* (input) {
      const operation = "WorkingCopyService.getLog";
      const folder = yield* requireWorkspace(operation, input.cwd);
      if (yield* gitFolder.owns(folder)) {
        if (input.path !== undefined) yield* requireInside(operation, folder, [input.path]);
        return yield* gitFolder.getLog(folder, input);
      }
      const { cwd, target } = yield* historyTarget(operation, input);
      const [found, info] = yield* Effect.all([readLog(input), readInfo(operation, cwd, target)], {
        concurrency: 2,
      });
      const merges = input.path === undefined ? yield* readMerges(cwd, found) : null;
      const newer = found.revisions.filter(({ revision }) => revision > Number(info.revision));
      const result = (missing: ReadonlyArray<number>) =>
        svnLogResult(found, missing, svnBranchLabel(info.location), merges?.side, merges?.origins);
      if (newer.length === 0) return result([]);
      const run = (args: ReadonlyArray<string>) =>
        runSvn({ operation, cwd, args, target, maxOutputBytes: VERBOSE_STATUS_MAX_BYTES });
      const [changes, status] = yield* Effect.all(
        [
          run([
            "log",
            "--xml",
            "--verbose",
            "--revision",
            `${newer[0]!.revision}:${newer.at(-1)!.revision}`,
          ]),
          run(["status", "--verbose", "--xml"]),
        ],
        { concurrency: 2 },
      );
      return result(
        incomingRevisions({
          log: changes.stdout,
          status: status.stdout,
          location: info.location,
          windowsPaths: platform === "win32",
        }),
      );
    },
  );

  const revisionOf = (operation: string, cwd: string, name: string) => {
    const revision = /^r(\d{1,15})$/.exec(name)?.[1];
    return revision === undefined
      ? Effect.fail(actionError(operation, cwd, "This is not an SVN revision.")())
      : Effect.succeed(Number(revision));
  };

  const getRevisionFiles: WorkingCopyService["Service"]["getRevisionFiles"] = Effect.fn(
    "WorkingCopyService.getRevisionFiles",
  )(function* (input) {
    const operation = "WorkingCopyService.getRevisionFiles";
    const folder = yield* requireWorkspace(operation, input.cwd);
    if (yield* gitFolder.owns(folder)) return yield* gitFolder.getRevisionFiles(folder, input);
    const { cwd, target } = yield* historyTarget(operation, input);
    const revision = yield* revisionOf(operation, cwd, input.revision);
    const filesOf = (from: string) =>
      runSvn({
        operation,
        cwd,
        args: ["log", "--xml", "--verbose", "--revision", String(revision)],
        target: from,
        maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
      }).pipe(Effect.map((output) => parseSvnLogFiles(output.stdout)));
    let files = yield* filesOf(target);
    // A merged revision changed another branch, not this folder.
    if (files.length === 0) {
      const { root } = yield* readInfo(operation, cwd, target);
      files = yield* filesOf(svnUrlAt(root, "", revision));
    }
    return { files: files.slice(0, MAX_ENTRIES), totalFiles: files.length };
  });

  const getRevisionDiff: WorkingCopyService["Service"]["getRevisionDiff"] = Effect.fn(
    "WorkingCopyService.getRevisionDiff",
  )(function* (input) {
    const operation = "WorkingCopyService.getRevisionDiff";
    const folder = yield* requireWorkspace(operation, input.cwd);
    if (yield* gitFolder.owns(folder)) return yield* gitFolder.getRevisionDiff(folder, input);
    const { cwd, target } = yield* historyTarget(operation, input);
    const revision = yield* revisionOf(operation, cwd, input.revision);
    // An external lives in another repository, so the root comes from the file asked about.
    const { root } = yield* readInfo(operation, cwd, target);
    const diff = yield* runSvn({
      operation,
      cwd,
      args: ["diff", "--internal-diff", "--depth", "empty", "--change", String(revision)],
      target: svnUrlAt(root, input.file, revision),
      maxOutputBytes: DIFF_MAX_BYTES,
    });
    const { patch, properties, binary } = parseSvnFileDiff(diff.stdout, input.file.slice(1));
    return {
      content:
        patch !== ""
          ? "text"
          : diff.stdoutTruncated
            ? "too-large"
            : binary
              ? "binary"
              : "unchanged",
      patch,
      truncated: diff.stdoutTruncated,
      properties,
    };
  });

  /** The changes not committed yet, new and missing files included, as Git's view has them. */
  const reviewWorkingTree = Effect.fn("WorkingCopyService.reviewWorkingTree")(function* (
    operation: string,
    cwd: string,
    options: ReadonlyArray<string>,
    /** The files asked for; without them, all. */
    wanted: ReadonlyArray<string> | undefined,
  ) {
    const all = withoutConflictLeftovers(yield* readEntries(operation, cwd));
    const entries =
      wanted === undefined
        ? all
        : all.filter(({ path: name }) =>
            wanted.some((file) => file === name || file.startsWith(`${name}/`)),
          );
    const isWanted = (name: string) => wanted === undefined || wanted.includes(name);
    const statuses = new Map(entries.map((entry) => [entry.path, entry.status]));
    const { sections, truncated } = yield* diffPaths(
      operation,
      cwd,
      entries.filter(isDiffable),
      options,
    );
    const renames = renamedFiles(entries, sections);
    const moved = new Set(renames.values());
    const files: SvnReviewFile[] = [];
    const added: string[] = [];
    for (const [name, section] of sections) {
      if (moved.has(name) || !isWanted(name)) continue;
      const status = nearestStatus(statuses, name);
      const file = reviewFileOf(name, section, status, renames.get(name));
      // svn has no lines for a copy, nor for an empty file.
      if (file === null) {
        if (status === "added" || status === "replaced") added.push(name);
        continue;
      }
      // Git has no changes of a folder itself.
      const hasLines = file.additions + file.deletions > 0;
      if (hasLines || !(yield* isDirectory(path.join(cwd, name)))) files.push(file);
    }
    for (const entry of entries) {
      if (entry.status !== "unversioned" || added.length >= MAX_ENTRIES) continue;
      added.push(
        ...(yield* listNewFiles(cwd, entry.path, MAX_ENTRIES - added.length)).filter(isWanted),
      );
    }
    const created = yield* Effect.forEach(added, (name) => newReviewFile(cwd, name), {
      concurrency: 8,
    });
    const missing = yield* Effect.forEach(
      entries.filter((entry) => entry.status === "missing" && isWanted(entry.path)),
      ({ path: name }) =>
        readBase(operation, cwd, svnTarget(name), "BASE").pipe(
          Effect.map((content) => [
            wholeReviewFile(
              name,
              "deleted",
              wholeFilePatch(name, content ?? "", "deleted"),
              content === null,
            ),
          ]),
          // A folder has no content of its own.
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: 4 },
    );
    return { subject: "", files: [...files, ...created.flat(), ...missing.flat()], truncated };
  });

  /**
   * Everything the branch changed, committed or not, as Git compares a branch with its merge base.
   */
  const reviewBranch = Effect.fn("WorkingCopyService.reviewBranch")(function* (
    operation: string,
    cwd: string,
    base: BranchBase,
    options: ReadonlyArray<string>,
  ) {
    const baseAt = (name: string) => svnUrlAt(base.root, `${base.folder}${name}`, base.revision);
    const entries = withoutConflictLeftovers(yield* readEntries(operation, cwd)).filter(
      (entry) => entry.external === null && entry.status !== "unchanged",
    );
    // svn stops at the first file that is not on disk, so then the working copy is added by hand.
    const whole = entries.every((entry) => entry.status === "unversioned" || isDiffable(entry));
    const { location } = yield* readInfo(operation, cwd);
    const diff = yield* runSvn({
      operation,
      cwd,
      args: [
        "diff",
        "--internal-diff",
        "--ignore-properties",
        ...options,
        `--old=${baseAt("")}`,
        `--new=${whole ? "." : svnUrlAt(base.root, location.replace(/^\^/, ""), (yield* branches.newest(operation, cwd)) ?? "HEAD")}`,
      ],
      maxOutputBytes: REVISION_DIFF_MAX_BYTES,
    });
    const names = entries.map((entry) => entry.path);
    const sections = new Map(splitSvnDiff(diff.stdout, names));
    const files = new Map<string, SvnReviewFile>();
    for (const [name, section] of sections) {
      const file = reviewFileOf(name, section, comparedStatus(section.text));
      if (file !== null) files.set(name, file);
    }
    const changed = entries.slice(0, MAX_ENTRIES);
    const onDisk = changed.filter((entry) => entry.status === "unversioned");
    if (!whole) {
      for (const entry of changed) {
        if (entry.status === "deleted" || entry.status === "missing") {
          for (const name of files.keys()) {
            if (name !== entry.path && !name.startsWith(`${entry.path}/`)) continue;
            files.delete(name);
          }
        }
      }
      const compared = yield* Effect.forEach(
        changed.filter((entry) => entry.status !== "unversioned"),
        Effect.fnUntraced(function* ({ path: name, status }) {
          const old = yield* readBase(operation, cwd, baseAt(`/${name}`)).pipe(
            Effect.map((content) => ({ content })),
            Effect.orElseSucceed(() => null),
          );
          const gone = status === "deleted" || status === "missing";
          if (gone) {
            if (old === null) return [];
            const patch = wholeFilePatch(name, old.content ?? "", "deleted");
            return [wholeReviewFile(name, "deleted", patch, old.content === null)];
          }
          if (yield* isDirectory(path.join(cwd, name))) return [];
          if (old === null) return [yield* newReviewFile(cwd, name)].flat();
          const { stdout } = yield* runSvn({
            operation,
            cwd,
            args: [
              "diff",
              "--internal-diff",
              "--ignore-properties",
              ...options,
              `--old=${baseAt(`/${name}`)}`,
              `--new=${svnTarget(name)}`,
            ],
            maxOutputBytes: DIFF_MAX_BYTES,
          });
          const [section] = splitSvnDiff(stdout, [name]).values();
          const file = section && reviewFileOf(name, section, "modified");
          // The same as the base again, whatever the branch committed.
          if (!file) files.delete(name);
          return file ? [file] : [];
        }),
        { concurrency: 4 },
      );
      for (const file of compared.flat()) files.set(file.path, file);
    }
    const added = (yield* Effect.forEach(onDisk, (entry) =>
      listNewFiles(cwd, entry.path, MAX_ENTRIES),
    ))
      .flat()
      .slice(0, MAX_ENTRIES);
    const created = yield* Effect.forEach(added, (name) => newReviewFile(cwd, name), {
      concurrency: 8,
    });
    for (const file of created.flat()) files.set(file.path, file);
    return {
      subject: "",
      files: [...files.values()],
      truncated: diff.stdoutTruncated || entries.length > MAX_ENTRIES,
    };
  });

  /** A file only the working copy has; nothing for a folder or a link that leads elsewhere. */
  const newReviewFile = Effect.fnUntraced(
    function* (cwd: string, name: string) {
      const target = path.join(cwd, name);
      const real = yield* fileSystem.realPath(target);
      if (!KnownWorkspaces.isWithinRoot(path, real, cwd) || (yield* isDirectory(real))) return [];
      const file = yield* readNewFile(real, name);
      return [wholeReviewFile(name, "new", file.patch, file.content !== "unchanged")];
    },
    Effect.orElseSucceed((): SvnReviewFile[] => []),
  );

  /** A file as the repository has it; null when it is binary or too large to show. */
  const readBase = Effect.fn("WorkingCopyService.readBase")(function* (
    operation: string,
    cwd: string,
    target: string,
    revision?: string,
  ) {
    const { stdout, stdoutTruncated } = yield* runSvn({
      operation,
      cwd,
      args: ["cat", ...(revision === undefined ? [] : ["--revision", revision])],
      target,
      maxOutputBytes: DIFF_MAX_BYTES,
    });
    return stdoutTruncated || stdout.includes("\0") ? null : stdout;
  });

  const reviewOptions = (ignoreWhitespace = false) =>
    ignoreWhitespace ? ["--extensions", "-w --ignore-eol-style"] : [];

  // The client asks for a large revision's patches a few files at a time.
  const revisionReviews = yield* Cache.makeWith(
    (key: string) => {
      const operation = "WorkingCopyService.getReviewSources";
      const [revision, whitespace, cwd] = key.split("\n") as [string, string, string];
      return Effect.gen(function* () {
        const [{ location }, log, diff] = yield* Effect.all(
          [
            readInfo(operation, cwd),
            runSvn({
              operation,
              cwd,
              args: ["log", "--xml", "--verbose", "--revision", revision],
              target: ".",
              maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
            }),
            runSvn({
              operation,
              cwd,
              args: [
                "diff",
                "--internal-diff",
                ...reviewOptions(whitespace !== ""),
                "--change",
                revision,
              ],
              target: ".",
              maxOutputBytes: REVISION_DIFF_MAX_BYTES,
            }),
          ],
          { concurrency: 3 },
        );
        // Paths in the log start at the repository's root, those in the diff at the folder.
        const folder = `${location.replace(/^\^/, "").replace(/\/$/, "")}/`;
        const listed = parseSvnLogFiles(log.stdout).flatMap((file) =>
          file.path.startsWith(folder) ? [{ ...file, path: file.path.slice(folder.length) }] : [],
        );
        const statuses = new Map(listed.map((file) => [file.path, file.status]));
        const folders = new Set(
          listed.filter((file) => file.kind === "directory").map((file) => file.path),
        );
        const sections = splitSvnDiff(diff.stdout, [...statuses.keys()]);
        return {
          subject: parseSvnLog(log.stdout)[0]?.message.split("\n")[0]!.trim() ?? "",
          truncated: diff.stdoutTruncated,
          files: Array.from(sections).flatMap(([name, section]) => {
            if (name === "." || folders.has(name)) return [];
            const status = nearestStatus(statuses, name);
            const file = reviewFileOf(name, section, status);
            if (file !== null) return [file];
            return status !== "added" ? [] : [wholeReviewFile(name, "new", "")];
          }),
        };
      });
    },
    { capacity: 4, timeToLive: (exit) => (exit._tag === "Success" ? "5 minutes" : 0) },
  );

  const rangeReviews = new Map<
    string,
    {
      readonly base: BranchBase;
      readonly review: Effect.Success<ReturnType<typeof reviewBranch>>;
    }
  >();

  const getReviewSources: WorkingCopyService["Service"]["getReviewSources"] = Effect.fn(
    "WorkingCopyService.getReviewSources",
  )(function* (input) {
    const operation = "WorkingCopyService.getReviewSources";
    const cwd = yield* requireWorkspace(operation, input.cwd);
    if (!(yield* isSvnFolder(path.resolve(input.cwd)))) return null;
    const revision =
      input.commitSha === undefined ? null : yield* revisionOf(operation, cwd, input.commitSha);
    const requested = input.files ?? (input.file === undefined ? undefined : [input.file]);
    const isRange = revision === null && input.sourceKind === "branch-range";
    const rangeKey = [cwd, input.baseRef ?? "", input.ignoreWhitespace ? "ignored" : ""].join("\n");
    // The patches asked for next belong to the list just sent, and reading it again is slow.
    const listedRange = isRange && requested !== undefined ? rangeReviews.get(rangeKey) : undefined;
    const base = !isRange
      ? null
      : (listedRange?.base ?? (yield* branches.comparisonBase(operation, cwd, input.baseRef)));
    if (isRange && base === null) return [];
    const review =
      base !== null
        ? (listedRange?.review ??
          (yield* reviewBranch(operation, cwd, base, reviewOptions(input.ignoreWhitespace))))
        : revision === null
          ? yield* reviewWorkingTree(
              operation,
              cwd,
              reviewOptions(input.ignoreWhitespace),
              requested?.flatMap((file) => [
                file.path,
                ...(file.previousPath === null ? [] : [file.previousPath]),
              ]),
            )
          : yield* Cache.get(
              revisionReviews,
              [revision, input.ignoreWhitespace ? "ignored" : "", cwd].join("\n"),
            );
    if (base !== null && listedRange === undefined) {
      rangeReviews.delete(rangeKey);
      rangeReviews.set(rangeKey, { base, review });
      for (const key of rangeReviews.keys()) {
        if (rangeReviews.size <= MAX_RANGE_REVIEWS) break;
        rangeReviews.delete(key);
      }
    }
    const hash = (text: string) =>
      digest
        .digest(Digest.sha256, new TextEncoder().encode(text))
        .pipe(
          Effect.map(Hex.encode),
          Effect.mapError(actionError(operation, cwd, "The changes could not be compared.")),
        );
    const files = yield* Effect.forEach(
      review.files,
      Effect.fnUntraced(function* ({ patch, truncated, ...stat }) {
        const fingerprint = yield* hash(patch);
        return { patch, truncated, stat: { ...stat, fingerprint } };
      }),
    );
    const { subject } = review;
    const sourceOf = (shown: typeof files, diffHash: string): ReviewDiffPreviewSource => ({
      ...(base !== null
        ? {
            id: "branch-range",
            kind: "branch-range",
            title: `Changes vs ${base.name}`,
            baseRef: base.name,
            headRef: base.head,
          }
        : revision === null
          ? {
              id: "working-tree",
              kind: "working-tree",
              title: "Uncommitted",
              baseRef: "BASE",
              headRef: null,
            }
          : {
              id: `r${revision}`,
              kind: "commit",
              title: `Commit r${revision}`,
              ...(subject === "" ? {} : { commitSubject: subject }),
              baseRef: `r${revision - 1}`,
              headRef: `r${revision}`,
            }),
      files: shown.map((file) => file.stat),
      diffHash,
      diff: "",
      truncated: false,
    });
    if (requested !== undefined) {
      return files
        .filter((file) => requested.some(({ path: name }) => name === file.stat.path))
        .map((file) => ({
          ...sourceOf([file], file.stat.fingerprint),
          diff: file.patch,
          truncated: file.truncated,
        }));
    }
    const source = sourceOf(
      files,
      yield* hash(files.map(({ stat }) => `${stat.path}\n${stat.fingerprint}`).join("\n")),
    );
    return [
      // The client then asks for the patches of the files it shows.
      input.metadataOnly
        ? { ...source, truncated: review.truncated, patchesDeferred: true }
        : {
            ...source,
            diff: files.map((file) => file.patch).join(""),
            truncated: review.truncated || files.some((file) => file.truncated),
          },
    ];
  });

  const getReviewCommits: WorkingCopyService["Service"]["getReviewCommits"] = Effect.fn(
    "WorkingCopyService.getReviewCommits",
  )(function* (cwd) {
    yield* requireWorkspace("WorkingCopyService.getReviewCommits", cwd);
    if (!(yield* isSvnFolder(path.resolve(cwd)))) return null;
    const branch = yield* currentBranch(cwd);
    const onBranch = branch !== null && !branch.isDefault;
    const { revisions: found, hasMore } = yield* readLog({
      cwd,
      limit: MAX_REVIEW_COMMITS,
      ...(onBranch ? { ownOnly: true } : {}),
    });
    // The oldest one only made the branch.
    const revisions = onBranch && !hasMore ? found.slice(0, -1) : found;
    return {
      commits: revisions.map(({ revision, message, date }) => ({
        sha: `r${revision}`,
        subject: message.split("\n")[0]!.trim(),
        committedAt: date,
      })),
      truncated: hasMore,
    };
  });

  const getReviewFileContents: WorkingCopyService["Service"]["getReviewFileContents"] = Effect.fn(
    "WorkingCopyService.getReviewFileContents",
  )(function* (input) {
    const operation = "WorkingCopyService.getReviewFileContents";
    const cwd = yield* requireWorkspace(operation, input.cwd);
    if (!(yield* isSvnFolder(path.resolve(input.cwd)))) return null;
    yield* requireInside(operation, cwd, [input.oldPath, input.newPath]);
    const unavailable = actionError(operation, cwd, "The rest of this file cannot be shown.");
    const read = (target: string, revision?: string) =>
      readBase(operation, cwd, target, revision).pipe(
        Effect.filterOrFail((content) => content !== null, unavailable),
      );
    if (input.sourceKind === "commit") {
      const revision = yield* revisionOf(operation, cwd, input.headRef ?? "");
      const { root, location } = yield* readInfo(operation, cwd);
      const folder = location.replace(/^\^/, "").replace(/\/$/, "");
      const at = (name: string, peg: number) => read(svnUrlAt(root, `${folder}/${name}`, peg));
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new" ? Effect.succeed("") : at(input.oldPath, revision - 1),
          input.changeType === "deleted" ? Effect.succeed("") : at(input.newPath, revision),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
    const base =
      input.sourceKind === "branch-range"
        ? yield* branches.comparisonBase(operation, cwd, input.baseRef ?? undefined)
        : null;
    if (input.sourceKind === "branch-range" && base === null) return yield* unavailable();
    const readOld =
      base === null
        ? read(svnTarget(input.oldPath), "BASE")
        : read(svnUrlAt(base.root, `${base.folder}/${input.oldPath}`, base.revision));
    const readCurrent = Effect.gen(function* () {
      const real = yield* fileSystem.realPath(path.join(cwd, input.newPath));
      const { size } = yield* fileSystem.stat(real);
      if (!KnownWorkspaces.isWithinRoot(path, real, cwd) || Number(size) > DIFF_MAX_BYTES) {
        return yield* unavailable();
      }
      return new TextDecoder().decode(yield* fileSystem.readFile(real));
    }).pipe(Effect.mapError(unavailable));
    const [oldContents, newContents] = yield* Effect.all(
      [
        input.changeType === "new" ? Effect.succeed("") : readOld,
        input.changeType === "deleted" ? Effect.succeed("") : readCurrent,
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

  return WorkingCopyService.of({
    checkpoints,
    databasePath,
    currentBranch,
    listRefs,
    switchBranch,
    createBranch,
    getReviewSources,
    getReviewCommits,
    getReviewFileContents,
    getStatus,
    getFileDiff,
    getLineCounts,
    update,
    commit,
    add,
    revert,
    resolve,
    lock,
    unlock,
    setChangelist,
    setStaged,
    abortMerge,
    getStashes,
    createStash,
    stashAction,
    getProvider,
    getLog,
    getRevisionFiles,
    getRevisionDiff,
  });
});

export const layer = Layer.effect(WorkingCopyService, make);
