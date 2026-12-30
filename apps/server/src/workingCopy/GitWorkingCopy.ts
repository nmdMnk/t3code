import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import {
  type WorkingCopyActionError,
  type WorkingCopyCommitInput,
  type WorkingCopyCommitResult,
  type WorkingCopyCreateStashInput,
  type WorkingCopyEntry,
  type WorkingCopyFileDiffInput,
  type WorkingCopyFileDiffResult,
  type WorkingCopyLogInput,
  type WorkingCopyLogResult,
  type WorkingCopyResolution,
  type WorkingCopyRevisionDiffInput,
  type WorkingCopyRevisionFile,
  type WorkingCopyRevisionFilesInput,
  type WorkingCopyRevisionFilesResult,
  type WorkingCopyStatus,
  type WorkingCopyUpdateResult,
  type WorkingCopyStashActionInput,
} from "@t3tools/contracts/workingCopy";

import { formatCommitMessage, parseCustomCommitMessage } from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import {
  GIT_LOG_FORMAT,
  GIT_STASH_FORMAT,
  type GitStatus,
  parseGitLog,
  parseGitNameStatus,
  parseGitStashes,
  parseGitStatus,
} from "./gitOutput.ts";
import { splitByLength } from "./svnCommands.ts";
import type { makeCommitMessageGenerator } from "./WorkingCopyCommitMessage.ts";

const MAX_ENTRIES = 2_000;
const MAX_REVISIONS = 1_000;
const MAX_STASHES = 100;
const LIST_MAX_BYTES = 32_000_000;
const DIFF_MAX_BYTES = 1_000_000;
const MESSAGE_PATCH_MAX_BYTES = 200_000;
const COMMIT_TIMEOUT_MS = 10 * 60_000;
// Large assets behind a filter such as Git LFS make staging and discarding slow.
const FILES_TIMEOUT_MS = 10 * 60_000;

const NO_CONTENT = { patch: "", truncated: false, properties: null } as const;
/** Git would otherwise run the programs a repository names for diffs. */
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color"];
const PATHS_FROM_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

type ActionError = (
  operation: string,
  cwd: string,
  detail: string,
) => (cause?: unknown) => WorkingCopyActionError;

/** The files Git refuses to overwrite, from its untranslated messages. */
function overwrittenFiles(stderr: string): string | null {
  const overwritten = /files would be overwritten by merge:\n((?:\t.*\n)+)/.exec(
    stderr.replaceAll("\r\n", "\n"),
  );
  if (overwritten === null) return null;
  const files = overwritten[1]!.trim().split(/\n\t/);
  return files.length === 1 ? files[0]! : `${files[0]!} and ${files.length - 1} more`;
}

const reasonOf = (stderr: string) => /^(?:fatal|error): (.+)$/m.exec(stderr)?.[1];

/** Why a pull stopped before it merged anything. */
function pullFailureDetail(stderr: string): string {
  const files = overwrittenFiles(stderr);
  if (files !== null) {
    return `The pull would overwrite your uncommitted changes in ${files}. Commit, stash or discard them, then pull again.`;
  }
  // Git lists the files differently when the index is what stops it.
  if (/would be overwritten by merge:\r?\n  \S/.test(stderr)) {
    return "Git cannot merge while changes are staged. Commit or unstage them, then pull again.";
  }
  return reasonOf(stderr) ?? "Git could not pull.";
}

/** The file another program keeps open, which on Windows Git can neither replace nor delete. */
function busyFile(stderr: string): string | null {
  const match =
    /unable to unlink(?: old)? '(.+?)'|open\("(.+?)"\): Permission denied|unable to open or read (.+)|failed to remove (.+?): (?:Invalid|Permission|Device)/.exec(
      stderr,
    );
  return match?.slice(1).find((name) => name !== undefined) ?? null;
}

/**
 * The Source control panel's Git side. Push stays with T3 Code's own Git actions, and so does a pull
 * that needs no merge.
 */
export const makeGitWorkingCopy = Effect.fnUntraced(function* (options: {
  readonly actionError: ActionError;
  readonly generateCommitMessage: Effect.Success<typeof makeCommitMessageGenerator>;
  readonly readNewFile: (
    target: string,
    relativePath: string,
  ) => Effect.Effect<WorkingCopyFileDiffResult, PlatformError.PlatformError>;
}) {
  const { actionError } = options;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;

  /** As with SVN, the nearest repository wins; Git does in a folder that has both. */
  const owns = Effect.fn("GitWorkingCopy.owns")(function* (cwd: string) {
    for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
      const has = (name: string) =>
        fileSystem.exists(path.join(folder, name)).pipe(Effect.orElseSucceed(() => false));
      if (yield* has(".git")) return true;
      if ((yield* has(".svn")) || path.dirname(folder) === folder) return false;
    }
  });

  const run = Effect.fn("GitWorkingCopy.run")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    extra: Partial<GitVcsDriver.ExecuteGitInput> = {},
  ) {
    const failed = (detail: string) => actionError(operation, cwd, detail);
    const result = yield* git
      .execute({
        operation,
        cwd,
        args,
        maxOutputBytes: LIST_MAX_BYTES,
        ...extra,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError((cause) => failed(cause.detail)(cause)));
    if (result.exitCode !== 0 && extra.allowNonZeroExit !== true) {
      const detail = result.stderr.trim().replace(/^(?:fatal|error): /, "");
      return yield* failed(detail === "" ? "Git failed without saying why." : detail)();
    }
    return result;
  });

  const withPaths = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    paths: ReadonlyArray<string>,
  ) =>
    run(operation, cwd, [...args, ...PATHS_FROM_STDIN], {
      stdin: paths.join("\0"),
      env: { GIT_LITERAL_PATHSPECS: "1" },
      timeoutMs: FILES_TIMEOUT_MS,
    });

  const readFolder = Effect.fn("GitWorkingCopy.readFolder")(function* (
    operation: string,
    cwd: string,
  ) {
    const { stdout } = yield* run(operation, cwd, [
      "rev-parse",
      "--show-prefix",
      "--git-path",
      "MERGE_HEAD",
      "--git-path",
      "MERGE_MSG",
    ]);
    const [prefix = "", mergeHead = "", mergeMessage = ""] = stdout.split(/\r?\n/);
    const merging = yield* fileSystem
      .exists(path.resolve(cwd, mergeHead))
      .pipe(Effect.orElseSucceed(() => false));
    return { prefix, mergeMessagePath: merging ? path.resolve(cwd, mergeMessage) : null };
  });

  const readStatus = Effect.fn("GitWorkingCopy.readStatus")(function* (
    operation: string,
    cwd: string,
  ) {
    const [{ prefix, mergeMessagePath }, status] = yield* Effect.all(
      [
        readFolder(operation, cwd),
        run(
          operation,
          cwd,
          ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--find-renames"],
          // Reading must not take the lock an agent's own command may be waiting for.
          { env: { GIT_OPTIONAL_LOCKS: "0" } },
        ),
      ],
      { concurrency: 2 },
    );
    return { ...parseGitStatus(status.stdout, prefix), mergeMessagePath };
  });

  const labelOf = ({ branch, head }: GitStatus) => branch ?? head?.slice(0, 8) ?? "HEAD";

  const getStatus = Effect.fn("GitWorkingCopy.getStatus")(function* (cwd: string) {
    const status = yield* readStatus("GitWorkingCopy.getStatus", cwd);
    // Conflicts and staged files come first, so that a long list never hides what a commit takes.
    const entries = [
      ...status.entries.filter((entry) => entry.status === "conflicted"),
      ...status.entries.filter((entry) => entry.staged),
      ...status.entries.filter((entry) => !entry.staged && entry.status !== "conflicted"),
    ];
    return {
      provider: "git",
      location: labelOf(status),
      revision: status.head ?? "",
      ahead: status.ahead,
      behind: status.behind,
      merging: status.mergeMessagePath !== null,
      entries: entries.slice(0, MAX_ENTRIES),
      totalEntries: entries.length,
    } satisfies WorkingCopyStatus;
  });

  const diffResult = (output: GitVcsDriver.ExecuteGitResult): WorkingCopyFileDiffResult => {
    const start = output.stdout.search(/^@@ /m);
    const isBinary = start < 0 && /^Binary files .* differ$/m.test(output.stdout);
    return {
      ...NO_CONTENT,
      content:
        start >= 0
          ? "text"
          : output.stdoutTruncated
            ? "too-large"
            : isBinary
              ? "binary"
              : "unchanged",
      patch: start >= 0 ? output.stdout : "",
      truncated: output.stdoutTruncated,
    };
  };
  const DIFF_LIMIT = { maxOutputBytes: DIFF_MAX_BYTES, appendTruncationMarker: true } as const;

  const getFileDiff = Effect.fn("GitWorkingCopy.getFileDiff")(function* (
    cwd: string,
    input: WorkingCopyFileDiffInput,
  ) {
    const operation = "GitWorkingCopy.getFileDiff";
    const { entries } = yield* readStatus(operation, cwd);
    const entry = entries.find(
      ({ path: name, staged }) => name === input.path && staged === (input.staged ?? false),
    );
    if (entry === undefined) return { content: "unchanged", ...NO_CONTENT } as const;
    if (entry.status === "unversioned") {
      if (entry.kind === "directory") return { content: "directory", ...NO_CONTENT } as const;
      const target = path.join(cwd, entry.path);
      const info = yield* fileSystem.readLink(target).pipe(Effect.orElseSucceed(() => null));
      // A link's target may lie outside the project.
      if (info !== null) return { content: "binary", ...NO_CONTENT } as const;
      return yield* options
        .readNewFile(target, entry.path)
        .pipe(Effect.mapError(actionError(operation, cwd, "The file could not be read.")));
    }
    const output = yield* run(
      operation,
      cwd,
      [
        "diff",
        ...PLAIN_DIFF,
        "--find-renames",
        ...(entry.staged ? ["--cached"] : entry.status === "conflicted" ? ["--ours"] : []),
        "--",
        ...(entry.movedFrom === null ? [] : [entry.movedFrom]),
        entry.path,
      ],
      { ...DIFF_LIMIT, env: { GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" } },
    );
    return diffResult({ ...output, stdout: output.stdout.replace(/^\* Unmerged path .*\n/, "") });
  });

  const select = (status: GitStatus, paths: ReadonlyArray<string>) => {
    const names = new Set(paths);
    return status.entries.filter((entry) => names.has(entry.path));
  };
  const namesOf = (entries: ReadonlyArray<WorkingCopyEntry>) => [
    ...new Set(
      entries.flatMap((entry) =>
        entry.movedFrom === null ? [entry.path] : [entry.path, entry.movedFrom],
      ),
    ),
  ];

  const setStaged = Effect.fn("GitWorkingCopy.setStaged")(function* (
    cwd: string,
    paths: ReadonlyArray<string>,
    staged: boolean,
  ) {
    const operation = "GitWorkingCopy.setStaged";
    const status = yield* readStatus(operation, cwd);
    const names = namesOf(select(status, paths).filter((entry) => entry.staged !== staged));
    if (names.length === 0) return;
    yield* withPaths(operation, cwd, staged ? ["add", "--all"] : ["reset", "--quiet"], names);
  });

  /** Throws away what is not staged: changes go back to the index, new files are deleted. */
  const discard = Effect.fn("GitWorkingCopy.discard")(function* (
    cwd: string,
    paths: ReadonlyArray<string>,
  ) {
    const operation = "GitWorkingCopy.discard";
    const entries = select(yield* readStatus(operation, cwd), paths).filter(
      (entry) => !entry.staged && entry.status !== "conflicted",
    );
    const created = entries.filter((entry) => entry.status === "unversioned");
    const changed = namesOf(entries.filter((entry) => entry.status !== "unversioned"));
    if (changed.length > 0) {
      yield* withPaths(operation, cwd, ["restore", "--worktree"], changed);
    }
    for (const chunk of splitByLength(namesOf(created))) {
      yield* run(operation, cwd, ["clean", "--force", "-d", "--quiet", "--", ...chunk], {
        env: { GIT_LITERAL_PATHSPECS: "1" },
      });
    }
  });

  const resolve = Effect.fn("GitWorkingCopy.resolve")(function* (
    cwd: string,
    paths: ReadonlyArray<string>,
    resolution: WorkingCopyResolution,
  ) {
    const operation = "GitWorkingCopy.resolve";
    const conflicted = select(yield* readStatus(operation, cwd), paths).filter(
      (entry) => entry.status === "conflicted",
    );
    if (conflicted.length === 0) return;
    const names = namesOf(conflicted);
    if (resolution !== "current") {
      const side = resolution === "mine" ? "--ours" : "--theirs";
      yield* withPaths(operation, cwd, ["checkout", side], names);
    }
    yield* withPaths(operation, cwd, ["add", "--all"], names);
  });

  const withCheckout = <A, E, R>(operation: string, cwd: string, effect: Effect.Effect<A, E, R>) =>
    run(operation, cwd, ["rev-parse", "--show-toplevel"]).pipe(
      Effect.flatMap(({ stdout }) => withGitCheckoutLease(path.resolve(stdout.trim()), effect)),
    );

  /** Pulls with a merge. Conflicts are left for the panel. */
  const pull = Effect.fn("GitWorkingCopy.pull")(function* (cwd: string) {
    const operation = "GitWorkingCopy.pull";
    const failed = (detail: string) => actionError(operation, cwd, detail)();
    const before = yield* readStatus(operation, cwd);
    if (before.mergeMessagePath !== null) {
      return yield* failed("A merge is in progress. Commit or abort it, then pull again.");
    }
    for (const key of [`branch.${before.branch ?? ""}.rebase`, "pull.rebase"]) {
      const { stdout } = yield* run(operation, cwd, ["config", "--get", key], {
        allowNonZeroExit: true,
      });
      const value = stdout.trim();
      if (value === "") continue;
      if (value === "false") break;
      return yield* failed("Git is set to rebase when pulling. Pull in a terminal instead.");
    }
    const { exitCode, stderr } = yield* run(
      operation,
      cwd,
      ["pull", "--no-rebase", "--ff", "--no-edit"],
      { allowNonZeroExit: true, timeoutMs: FILES_TIMEOUT_MS, env: { LC_ALL: "C" } },
    );
    const after = yield* readStatus(operation, cwd);
    const conflicts = after.entries.filter((entry) => entry.status === "conflicted").length;
    if (exitCode !== 0 && conflicts === 0) return yield* failed(pullFailureDetail(stderr));
    return {
      status: before.head === after.head && conflicts === 0 ? "already_up_to_date" : "updated",
      revision: after.head?.slice(0, 8) ?? "",
      conflicts,
    } satisfies WorkingCopyUpdateResult;
  });

  const recentSubjects = (operation: string, cwd: string) =>
    run(operation, cwd, ["log", "-20", "--no-merges", "--format=%s"]).pipe(
      Effect.map(({ stdout }) => stdout.split("\n").filter((subject) => subject !== "")),
      Effect.orElseSucceed(() => []),
    );

  const readStaged = Effect.fn("GitWorkingCopy.readStaged")(function* (
    operation: string,
    cwd: string,
  ) {
    const diff = ["diff", "--cached", ...PLAIN_DIFF];
    const [summary, patch] = yield* Effect.all(
      [
        run(operation, cwd, [...diff, "--name-status"]),
        run(operation, cwd, [...diff, "--minimal", "--submodule=short"], {
          maxOutputBytes: MESSAGE_PATCH_MAX_BYTES,
          appendTruncationMarker: true,
        }),
      ],
      { concurrency: 2 },
    );
    return { stagedSummary: summary.stdout.trim(), stagedPatch: patch.stdout };
  });

  /** Refuses a commit that was pushed: replacing it there takes a force push, which the panel lacks. */
  const amend = Effect.fn("GitWorkingCopy.amend")(function* (
    cwd: string,
    status: Effect.Success<ReturnType<typeof readStatus>>,
    message: ReturnType<typeof parseCustomCommitMessage>,
  ) {
    const operation = "GitWorkingCopy.amend";
    const failed = (detail: string) => actionError(operation, cwd, detail)();
    if (status.head === null) return yield* failed("There is no commit to amend yet.");
    if (status.mergeMessagePath !== null) {
      return yield* failed("A merge is in progress. Commit or abort it first.");
    }
    if (message === null && !status.entries.some((entry) => entry.staged)) {
      return yield* failed("Stage the changes to add to the last commit, or write a new message.");
    }
    const pushed = yield* run(operation, cwd, [
      "for-each-ref",
      "--contains=HEAD",
      "--format=%(refname:short)",
      "refs/remotes",
    ]);
    // `origin/HEAD` is listed too, as a bare `origin`.
    const remoteBranch = pushed.stdout.split(/\r?\n/).find((name) => name.includes("/"));
    if (remoteBranch !== undefined) {
      return yield* failed(
        `The last commit is already on ${remoteBranch}, so it cannot be amended. Make a new commit instead.`,
      );
    }
    const { exitCode, stderr, stdout } = yield* run(
      operation,
      cwd,
      ["commit", "--amend", "--quiet", ...(message === null ? ["--no-edit"] : ["--file=-"])],
      {
        allowNonZeroExit: true,
        timeoutMs: COMMIT_TIMEOUT_MS,
        env: { LC_ALL: "C" },
        ...(message === null ? {} : { stdin: formatCommitMessage(message.subject, message.body) }),
      },
    );
    if (exitCode !== 0) {
      const output = `${stderr}\n${stdout}`.trim();
      return yield* failed(
        /would make\s+it empty/.test(output)
          ? "Nothing would be left in the last commit. Unstage something first."
          : output || "Git could not amend the commit.",
      );
    }
    const { stdout: created } = yield* run(operation, cwd, ["log", "-1", "--format=%H%n%s"]);
    const [revision = "", subject = ""] = created.split(/\r?\n/);
    return {
      status: "created",
      revisions: [revision.slice(0, 8)],
      subject,
    } satisfies WorkingCopyCommitResult;
  });

  const listStashes = (operation: string, cwd: string) =>
    run(operation, cwd, ["stash", "list", "-z", `--format=${GIT_STASH_FORMAT}`]).pipe(
      Effect.map(({ stdout }) => parseGitStashes(stdout)),
    );

  const createStash = Effect.fn("GitWorkingCopy.createStash")(function* (
    cwd: string,
    input: WorkingCopyCreateStashInput,
  ) {
    const operation = "GitWorkingCopy.createStash";
    const failed = (detail: string) => actionError(operation, cwd, detail)();
    const status = yield* readStatus(operation, cwd);
    if (status.head === null) return yield* failed("Make a first commit before you stash.");
    // Stashing resets the folder, which would forget the merge.
    if (status.mergeMessagePath !== null) {
      return yield* failed("A merge is in progress. Commit or abort it first.");
    }
    const conflicted = status.entries.find((entry) => entry.status === "conflicted");
    if (conflicted) return yield* failed(`${conflicted.path} is in conflict. Resolve it first.`);

    const newest = listStashes(operation, cwd).pipe(Effect.map((stashes) => stashes[0]?.id));
    const before = yield* newest;
    const message = input.message?.trim() ?? "";
    const { exitCode, stderr } = yield* run(
      operation,
      cwd,
      [
        "stash",
        "push",
        input.staged ? "--staged" : "--include-untracked",
        ...(message === "" ? [] : ["--message", message]),
      ],
      { allowNonZeroExit: true, timeoutMs: FILES_TIMEOUT_MS, env: { LC_ALL: "C" } },
    );
    const after = yield* newest;
    const saved = after !== before;
    if (exitCode === 0) return saved ? undefined : yield* failed("There is nothing to stash.");
    const busy = busyFile(stderr);
    const closeIt = `Another program has ${busy} open. Close it, then try again.`;
    // Git checks the whole patch before it touches a file, so all of the changes are still here.
    if (saved && input.staged && /patch does not apply/.test(stderr)) {
      yield* run(operation, cwd, ["stash", "drop", "--quiet", "stash@{0}"]);
      return yield* failed(
        busy === null
          ? "A staged file has more changes on the same lines. Stage those too, or stash all changes."
          : closeIt,
      );
    }
    if (saved) {
      return yield* failed(
        `Your changes are safe in the stash, but ${busy === null ? "Git could not clear all of them from the folder" : `another program has ${busy} open, so some are still in the folder`}. Discard those before you pop the stash.`,
      );
    }
    return yield* failed(
      busy === null ? (reasonOf(stderr) ?? "Git could not stash the changes.") : closeIt,
    );
  });

  const stashAction = Effect.fn("GitWorkingCopy.stashAction")(function* (
    cwd: string,
    { id, action }: WorkingCopyStashActionInput,
  ) {
    const operation = "GitWorkingCopy.stashAction";
    const failed = (detail: string) => actionError(operation, cwd, detail)();
    // Git counts stashes from the newest, so another one moves them all.
    const index = (yield* listStashes(operation, cwd)).findIndex((stash) => stash.id === id);
    if (index === -1) return yield* failed("This stash is gone. Open the list again.");
    const name = `stash@{${index}}`;
    if (action === "drop") {
      yield* run(operation, cwd, ["stash", "drop", "--quiet", name]);
      return { conflicts: 0 };
    }

    // Git finds these only after it has applied the rest.
    const [root, created] = yield* Effect.all([
      run(operation, cwd, ["rev-parse", "--show-toplevel"]),
      run(operation, cwd, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", `${id}^3`], {
        allowNonZeroExit: true,
      }),
    ]);
    const existing = yield* Effect.filter(
      created.exitCode === 0 ? created.stdout.split("\0").filter(Boolean) : [],
      (file) =>
        fileSystem
          .exists(path.join(root.stdout.trim(), file))
          .pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 16 },
    );
    if (existing.length > 0) {
      return yield* failed(
        `${existing[0]!} is in the stash and in the folder. Move or delete it, then try again.`,
      );
    }

    const { exitCode, stderr } = yield* run(operation, cwd, ["stash", action, "--quiet", name], {
      allowNonZeroExit: true,
      timeoutMs: FILES_TIMEOUT_MS,
      env: { LC_ALL: "C" },
    });
    if (exitCode === 0) return { conflicts: 0 };
    const busy = busyFile(stderr);
    if (busy !== null) {
      return yield* failed(
        `Another program has ${busy} open, so only part of the stash came back. The stash is kept: close the program, discard that part, then try again.`,
      );
    }
    const files = overwrittenFiles(stderr);
    if (files !== null) {
      return yield* failed(
        `The stash would overwrite your uncommitted changes in ${files}. Commit, stash or discard them first.`,
      );
    }
    const { entries } = yield* readStatus(operation, cwd);
    const conflicts = entries.filter((entry) => entry.status === "conflicted").length;
    if (conflicts > 0) return { conflicts };
    return yield* failed(reasonOf(stderr) ?? "Git could not apply the stash.");
  });

  /** Commits what is staged, or everything when nothing is, as T3 Code's own Commit does. */
  const commit = Effect.fn("GitWorkingCopy.commit")(function* (
    cwd: string,
    input: WorkingCopyCommitInput,
  ) {
    const operation = "GitWorkingCopy.commit";
    const nothing = { status: "skipped_no_changes" } as const;
    const status = yield* readStatus(operation, cwd);
    const conflicted = status.entries.find((entry) => entry.status === "conflicted");
    if (conflicted) {
      const detail = `${conflicted.path} is in conflict. Resolve it, then commit.`;
      return yield* actionError(operation, cwd, detail)();
    }
    const failed = (cause: { readonly detail: string }) =>
      actionError(operation, cwd, cause.detail)(cause);
    let message = parseCustomCommitMessage(input.message ?? "");
    if (input.amend) return yield* amend(cwd, status, message);
    if (message === null && status.mergeMessagePath !== null) {
      const written = yield* fileSystem
        .readFileString(status.mergeMessagePath)
        .pipe(Effect.orElseSucceed(() => ""));
      message = parseCustomCommitMessage(written.replace(/^#.*$/gm, ""));
    }
    if (message === null) {
      const changes = input.staged
        ? yield* readStaged(operation, cwd)
        : yield* git.prepareCommitContext(cwd).pipe(Effect.mapError(failed));
      if (changes === null || changes.stagedSummary === "") return nothing;
      const generated = yield* options
        .generateCommitMessage({
          cwd,
          location: labelOf(status),
          summary: changes.stagedSummary,
          patch: changes.stagedPatch,
          recentSubjects: recentSubjects(operation, cwd),
        })
        .pipe(
          Effect.mapError(
            actionError(operation, cwd, "The commit message could not be generated. Write one."),
          ),
        );
      message = {
        subject: generated.subject,
        body: generated.message.slice(generated.subject.length).trim(),
      };
    }
    const { subject, body } = message;
    return yield* git
      .commit(cwd, subject, body, {
        timeoutMs: COMMIT_TIMEOUT_MS,
        ...(status.branch === null ? {} : { expectedBranch: status.branch }),
        ...(input.staged ? {} : { stage: { unverified: true } }),
      })
      .pipe(
        Effect.map(({ commitSha }): WorkingCopyCommitResult => ({
          status: "created",
          revisions: [commitSha.slice(0, 8)],
          subject,
        })),
        Effect.catchTags({ GitNothingToCommitError: () => Effect.succeed(nothing) }),
        Effect.mapError(failed),
      );
  });

  const refExists = (operation: string, cwd: string, ref: string) =>
    run(operation, cwd, ["show-ref", "--verify", "--quiet", ref], {
      allowNonZeroExit: true,
    }).pipe(Effect.map(({ exitCode }) => exitCode === 0));

  /** The remote's default branch, which the current branch most likely started from. */
  const readBase = Effect.fn("GitWorkingCopy.readBase")(
    function* (operation: string, cwd: string) {
      const remote = yield* git.resolvePrimaryRemoteName(cwd);
      const branch = yield* git.resolveDefaultBranchName(cwd, remote);
      const ref = `refs/remotes/${remote}/${branch}`;
      return branch !== null && (yield* refExists(operation, cwd, ref)) ? ref : null;
    },
    Effect.orElseSucceed(() => null),
  );

  /** The current branch with its upstream and the branch it started from, as VS Code shows it. */
  const getLog = Effect.fn("GitWorkingCopy.getLog")(function* (
    cwd: string,
    input: WorkingCopyLogInput,
  ) {
    const operation = "GitWorkingCopy.getLog";
    const status = yield* readStatus(operation, cwd);
    const nothing: WorkingCopyLogResult = { revisions: [], incoming: [], hasMore: false };
    if (status.head === null) return nothing;
    const [upstream, base] = yield* Effect.all(
      [
        status.ahead === null
          ? Effect.succeed(null)
          : run(operation, cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]).pipe(
              Effect.map(({ stdout }) => stdout.trim()),
            ),
        readBase(operation, cwd),
      ],
      { concurrency: 2 },
    );
    const limit = Math.min(input.limit, MAX_REVISIONS);
    const file = input.path;
    const tips = file === undefined ? [upstream, base].filter((ref) => ref !== null) : [];
    const [log, behind] = yield* Effect.all(
      [
        run(
          operation,
          cwd,
          [
            "log",
            "-z",
            "--decorate=full",
            `--format=${GIT_LOG_FORMAT}`,
            `--max-count=${limit + 1}`,
            "--topo-order",
            ...(file === undefined ? [] : ["--follow"]),
            "HEAD",
            ...tips,
            "--",
            ...(file === undefined ? [] : [file]),
          ],
          file === undefined ? {} : { env: { GIT_LITERAL_PATHSPECS: "1" } },
        ),
        upstream === null || status.behind === 0
          ? Effect.succeed(new Set<string>())
          : run(operation, cwd, [
              "rev-list",
              `--max-count=${MAX_REVISIONS}`,
              upstream,
              "^HEAD",
            ]).pipe(Effect.map(({ stdout }) => new Set(stdout.split("\n")))),
      ],
      { concurrency: 2 },
    );
    const found = parseGitLog(log.stdout, { upstream, base });
    const revisions = found.slice(0, limit).map((revision, index) =>
      // Commits that did not touch the file are left out, so its own line joins the rest.
      file === undefined
        ? revision
        : { ...revision, parents: found.slice(index + 1, index + 2).map(({ id }) => id) },
    );
    return {
      revisions,
      incoming: revisions.flatMap(({ id }) => (behind.has(id) ? [id] : [])),
      hasMore: found.length > limit && limit < MAX_REVISIONS,
    };
  });

  /** A merge is compared with the branch it went into. */
  const showRevision = (
    operation: string,
    cwd: string,
    revision: string,
    args: ReadonlyArray<string>,
    extra?: Partial<GitVcsDriver.ExecuteGitInput>,
  ) =>
    /^[0-9a-f]{40,64}$/.test(revision)
      ? run(
          operation,
          cwd,
          ["show", "-m", "--first-parent", "--format=", "--find-renames", ...PLAIN_DIFF, ...args],
          extra,
        )
      : Effect.fail(actionError(operation, cwd, "This is not a Git commit.")());

  const readRevisionFiles = (operation: string, cwd: string, revision: string) =>
    showRevision(operation, cwd, revision, ["--name-status", "-z", revision, "--"]).pipe(
      Effect.map(({ stdout }) => parseGitNameStatus(stdout)),
    );

  /** The commits that hold a stash: the changes, and the new files when it has any. */
  const stashParts = Effect.fn("GitWorkingCopy.stashParts")(function* (
    operation: string,
    cwd: string,
    id: string,
  ) {
    const files = yield* readRevisionFiles(operation, cwd, id);
    const { stdout } = yield* run(operation, cwd, ["rev-parse", "--verify", "--quiet", `${id}^3`], {
      allowNonZeroExit: true,
    });
    const created = stdout.trim();
    return [
      { revision: id, files },
      ...(created === ""
        ? []
        : [{ revision: created, files: yield* readRevisionFiles(operation, cwd, created) }]),
    ];
  });

  const getRevisionFiles = Effect.fn("GitWorkingCopy.getRevisionFiles")(function* (
    cwd: string,
    { revision, stash }: WorkingCopyRevisionFilesInput,
  ) {
    const operation = "GitWorkingCopy.getRevisionFiles";
    const files = stash
      ? (yield* stashParts(operation, cwd, revision)).flatMap((part) => part.files)
      : yield* readRevisionFiles(operation, cwd, revision);
    return {
      files: files.slice(0, MAX_ENTRIES),
      totalFiles: files.length,
    } satisfies WorkingCopyRevisionFilesResult;
  });

  const getRevisionDiff = Effect.fn("GitWorkingCopy.getRevisionDiff")(function* (
    cwd: string,
    input: WorkingCopyRevisionDiffInput,
  ) {
    const operation = "GitWorkingCopy.getRevisionDiff";
    const parts = input.stash
      ? yield* stashParts(operation, cwd, input.revision)
      : [
          {
            revision: input.revision,
            files: yield* readRevisionFiles(operation, cwd, input.revision),
          },
        ];
    const isAsked = (file: WorkingCopyRevisionFile) => file.path === input.file;
    const { revision, files } = parts.find((part) => part.files.some(isAsked)) ?? parts[0]!;
    const from = files.find(isAsked)?.copiedFrom ?? null;
    const names = from === null ? [input.file] : [from, input.file];
    const output = yield* showRevision(
      operation,
      cwd,
      revision,
      [revision, "--", ...names.map((file) => `:(top,literal)${file}`)],
      DIFF_LIMIT,
    );
    return diffResult(output);
  });

  return {
    owns,
    getStatus,
    getFileDiff,
    setStaged,
    discard,
    resolve,
    pull: (cwd: string) => withCheckout("GitWorkingCopy.pull", cwd, pull(cwd)),
    abortMerge: (cwd: string) => {
      const operation = "GitWorkingCopy.abortMerge";
      return withCheckout(
        operation,
        cwd,
        run(operation, cwd, ["merge", "--abort"], { timeoutMs: FILES_TIMEOUT_MS }),
      ).pipe(Effect.asVoid);
    },
    getStashes: (cwd: string) =>
      listStashes("GitWorkingCopy.getStashes", cwd).pipe(
        Effect.map((stashes) => ({ stashes: stashes.slice(0, MAX_STASHES) })),
      ),
    createStash: (cwd: string, input: WorkingCopyCreateStashInput) =>
      withCheckout("GitWorkingCopy.createStash", cwd, createStash(cwd, input)),
    stashAction: (cwd: string, input: WorkingCopyStashActionInput) =>
      withCheckout("GitWorkingCopy.stashAction", cwd, stashAction(cwd, input)),
    commit,
    getLog,
    getRevisionFiles,
    getRevisionDiff,
  };
});
