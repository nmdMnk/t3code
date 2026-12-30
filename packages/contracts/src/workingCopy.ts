import * as Schema from "effect/Schema";
import { NonBlankString, PositiveInt } from "./baseSchemas.ts";
import { VcsError } from "./vcs.ts";

export const WorkingCopyEntryStatus = Schema.Literals([
  "modified",
  "added",
  "deleted",
  "replaced",
  "renamed",
  "missing",
  "conflicted",
  "obstructed",
  "incomplete",
  "unversioned",
  /** Listed only because it is locked or in a changelist. */
  "unchanged",
]);
export type WorkingCopyEntryStatus = typeof WorkingCopyEntryStatus.Type;

export const WorkingCopyEntry = Schema.Struct({
  /** Relative to the requested folder, `/`-separated. */
  path: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  status: WorkingCopyEntryStatus,
  propertiesModified: Schema.Boolean,
  treeConflict: Schema.Boolean,
  movedFrom: Schema.NullOr(Schema.String),
  movedTo: Schema.NullOr(Schema.String),
  changelist: Schema.NullOr(Schema.String),
  /** This working copy holds the file's lock in the repository. */
  locked: Schema.Boolean,
  /** Folder of the external that owns this entry, which commits on its own. */
  external: Schema.NullOr(Schema.String),
  /** In Git's index. A file changed again after that is listed twice. Never true for SVN. */
  staged: Schema.Boolean,
});
export type WorkingCopyEntry = typeof WorkingCopyEntry.Type;

export const WorkingCopyStatusInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyStatusInput = typeof WorkingCopyStatusInput.Type;

export const WorkingCopyStatus = Schema.Struct({
  provider: Schema.Literals(["svn", "git"]),
  /** Where the folder lives in its SVN repository, such as `^/trunk`, or Git's branch. */
  location: Schema.String,
  revision: Schema.String,
  /** Commits to push and to pull; null without an upstream branch, and for SVN. */
  ahead: Schema.NullOr(Schema.Number),
  behind: Schema.NullOr(Schema.Number),
  /** Whether a Git merge waits for its commit, which may change nothing. */
  merging: Schema.Boolean,
  entries: Schema.Array(WorkingCopyEntry),
  /** Every changed entry, of which `entries` holds the first ones. */
  totalEntries: Schema.Number,
});
export type WorkingCopyStatus = typeof WorkingCopyStatus.Type;

export const WorkingCopyStatusResult = Schema.Struct({
  /** Null when the folder is in no supported working copy. */
  workingCopy: Schema.NullOr(WorkingCopyStatus),
});
export type WorkingCopyStatusResult = typeof WorkingCopyStatusResult.Type;

export const WorkingCopyFileDiffInput = Schema.Struct({
  cwd: NonBlankString,
  path: NonBlankString,
  /** What is staged of the file, instead of what is not. */
  staged: Schema.optionalKey(Schema.Boolean),
});
export type WorkingCopyFileDiffInput = typeof WorkingCopyFileDiffInput.Type;

export const WorkingCopyFileDiffResult = Schema.Struct({
  content: Schema.Literals(["text", "binary", "directory", "missing", "unchanged", "too-large"]),
  /** Git-style patch; empty unless `content` is `text`. */
  patch: Schema.String,
  /** The patch stops early because the full diff is too long to show. */
  truncated: Schema.Boolean,
  /** Property changes as the version control client prints them. */
  properties: Schema.NullOr(Schema.String),
});
export type WorkingCopyFileDiffResult = typeof WorkingCopyFileDiffResult.Type;

export const WorkingCopyLineCountsInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyLineCountsInput = typeof WorkingCopyLineCountsInput.Type;

export const WorkingCopyLineCounts = Schema.Struct({
  /** Text files only. A path svn cannot print as UTF-8 may not match the status. */
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, additions: Schema.Number, deletions: Schema.Number }),
  ),
  /** Some changes were too large to count. */
  truncated: Schema.Boolean,
});
export type WorkingCopyLineCounts = typeof WorkingCopyLineCounts.Type;

/** Acts on the listed entries of the working copy, named as its status names them. */
export const WorkingCopyPathsInput = Schema.Struct({
  cwd: NonBlankString,
  paths: Schema.Array(NonBlankString),
});
export type WorkingCopyPathsInput = typeof WorkingCopyPathsInput.Type;

export const WorkingCopyUpdateInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyUpdateInput = typeof WorkingCopyUpdateInput.Type;

export const WorkingCopyUpdateResult = Schema.Struct({
  status: Schema.Literals(["updated", "already_up_to_date"]),
  revision: Schema.String,
  /** Entries left in conflict, from this update or an earlier one. */
  conflicts: Schema.Number,
});
export type WorkingCopyUpdateResult = typeof WorkingCopyUpdateResult.Type;

export const WorkingCopyCommitInput = Schema.Struct({
  cwd: NonBlankString,
  /** What SVN commits. Git commits what is staged, or everything. */
  paths: Schema.Array(NonBlankString),
  staged: Schema.optionalKey(Schema.Boolean),
  /** Generated from the changes when blank. */
  message: Schema.optionalKey(Schema.String),
  /**
   * Changes Git's last commit instead: adds what is staged and nothing else, and keeps the commit's
   * message when `message` is blank.
   */
  amend: Schema.optionalKey(Schema.Boolean),
});
export type WorkingCopyCommitInput = typeof WorkingCopyCommitInput.Type;

export const WorkingCopyCommitResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("created"),
    /** One per repository written to: externals commit on their own. */
    revisions: Schema.Array(Schema.String),
    subject: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("skipped_no_changes") }),
]);
export type WorkingCopyCommitResult = typeof WorkingCopyCommitResult.Type;

/** What stands after a conflict: a side in full, or the file as it is on disk. */
export const WorkingCopyResolution = Schema.Literals(["mine", "theirs", "current"]);
export type WorkingCopyResolution = typeof WorkingCopyResolution.Type;

export const WorkingCopyResolveInput = Schema.Struct({
  ...WorkingCopyPathsInput.fields,
  resolution: WorkingCopyResolution,
});
export type WorkingCopyResolveInput = typeof WorkingCopyResolveInput.Type;

export const WorkingCopySetChangelistInput = Schema.Struct({
  ...WorkingCopyPathsInput.fields,
  /** Null takes the files out of their changelist. */
  changelist: Schema.NullOr(NonBlankString),
});
export type WorkingCopySetChangelistInput = typeof WorkingCopySetChangelistInput.Type;

export const WorkingCopyLockInput = Schema.Struct({
  ...WorkingCopyPathsInput.fields,
  /** Takes the lock from whoever holds it. */
  force: Schema.optionalKey(Schema.Boolean),
});
export type WorkingCopyLockInput = typeof WorkingCopyLockInput.Type;

export const WorkingCopyAbortMergeInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyAbortMergeInput = typeof WorkingCopyAbortMergeInput.Type;

export const WorkingCopyStash = Schema.Struct({
  /** The stash's commit, which stays the same while others come and go. */
  id: Schema.String,
  /** Where it was made. Worktrees of one repository share their stashes. */
  branch: Schema.String,
  message: Schema.String,
  /** ISO time. */
  date: Schema.String,
});
export type WorkingCopyStash = typeof WorkingCopyStash.Type;

export const WorkingCopyStashesInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyStashesInput = typeof WorkingCopyStashesInput.Type;

export const WorkingCopyStashesResult = Schema.Struct({
  /** Newest first. */
  stashes: Schema.Array(WorkingCopyStash),
});
export type WorkingCopyStashesResult = typeof WorkingCopyStashesResult.Type;

export const WorkingCopyCreateStashInput = Schema.Struct({
  cwd: NonBlankString,
  /** Only what is staged, instead of every change and new file. */
  staged: Schema.Boolean,
  /** Named after the last commit when blank. */
  message: Schema.optionalKey(Schema.String),
});
export type WorkingCopyCreateStashInput = typeof WorkingCopyCreateStashInput.Type;

export const WorkingCopyStashActionInput = Schema.Struct({
  cwd: NonBlankString,
  id: NonBlankString,
  /** `pop` applies it, then drops it unless files are in conflict. */
  action: Schema.Literals(["apply", "pop", "drop"]),
});
export type WorkingCopyStashActionInput = typeof WorkingCopyStashActionInput.Type;

export const WorkingCopyStashActionResult = Schema.Struct({ conflicts: Schema.Number });
export type WorkingCopyStashActionResult = typeof WorkingCopyStashActionResult.Type;

export const WorkingCopySetStagedInput = Schema.Struct({
  ...WorkingCopyPathsInput.fields,
  staged: Schema.Boolean,
});
export type WorkingCopySetStagedInput = typeof WorkingCopySetStagedInput.Type;

export const WorkingCopyProviderInput = Schema.Struct({ cwd: NonBlankString });
export type WorkingCopyProviderInput = typeof WorkingCopyProviderInput.Type;

export const WorkingCopyProviderResult = Schema.Struct({
  provider: Schema.NullOr(Schema.Literals(["svn"])),
});
export type WorkingCopyProviderResult = typeof WorkingCopyProviderResult.Type;

const historyTarget = {
  cwd: NonBlankString,
  /** One file or folder of the working copy; the whole folder when absent. */
  path: Schema.optionalKey(NonBlankString),
};

export const WorkingCopyLogInput = Schema.Struct({ ...historyTarget, limit: PositiveInt });
export type WorkingCopyLogInput = typeof WorkingCopyLogInput.Type;

export const WorkingCopyRevisionRef = Schema.Struct({
  name: Schema.String,
  /** `base` is the shared line of work: the remote's default branch, or SVN's `HEAD`. */
  kind: Schema.Literals(["current", "upstream", "base", "branch", "remote", "tag"]),
});
export type WorkingCopyRevisionRef = typeof WorkingCopyRevisionRef.Type;

export const WorkingCopyRevision = Schema.Struct({
  /** `r12` for SVN, the full hash for Git. */
  id: Schema.String,
  /** What to show of it. */
  label: Schema.String,
  /** Of the listed history, the one it was made on first. */
  parents: Schema.Array(Schema.String),
  refs: Schema.Array(WorkingCopyRevisionRef),
  author: Schema.String,
  /** ISO time, empty when the repository hides or lost it. */
  date: Schema.String,
  message: Schema.String,
});
export type WorkingCopyRevision = typeof WorkingCopyRevision.Type;

export const WorkingCopyLogResult = Schema.Struct({
  /** Newest first. */
  revisions: Schema.Array(WorkingCopyRevision),
  /** The listed ones that the working copy does not have yet. */
  incoming: Schema.Array(Schema.String),
  hasMore: Schema.Boolean,
});
export type WorkingCopyLogResult = typeof WorkingCopyLogResult.Type;

export const WorkingCopyRevisionFilesInput = Schema.Struct({
  ...historyTarget,
  /** The `id` of a listed revision, or of a stash. */
  revision: NonBlankString,
  /** The revision is a stash, which keeps new files apart from the changes. */
  stash: Schema.optionalKey(Schema.Boolean),
});
export type WorkingCopyRevisionFilesInput = typeof WorkingCopyRevisionFilesInput.Type;

export const WorkingCopyRevisionFile = Schema.Struct({
  /** From the root of the repository: `/trunk/a.txt` in SVN, `src/a.txt` in Git. */
  path: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  status: Schema.Literals(["modified", "added", "deleted", "replaced", "renamed"]),
  copiedFrom: Schema.NullOr(Schema.String),
});
export type WorkingCopyRevisionFile = typeof WorkingCopyRevisionFile.Type;

export const WorkingCopyRevisionFilesResult = Schema.Struct({
  files: Schema.Array(WorkingCopyRevisionFile),
  /** Every changed path, of which `files` holds the first ones. */
  totalFiles: Schema.Number,
});
export type WorkingCopyRevisionFilesResult = typeof WorkingCopyRevisionFilesResult.Type;

export const WorkingCopyRevisionDiffInput = Schema.Struct({
  ...WorkingCopyRevisionFilesInput.fields,
  /** As the revision's files name it. */
  file: NonBlankString,
});
export type WorkingCopyRevisionDiffInput = typeof WorkingCopyRevisionDiffInput.Type;

export class WorkingCopyActionError extends Schema.TaggedError<WorkingCopyActionError>()(
  "WorkingCopyActionError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
    /** Who holds the lock that was asked for. */
    lockedBy: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const WorkingCopyError = Schema.Union([...VcsError.members, WorkingCopyActionError]);
export type WorkingCopyError = typeof WorkingCopyError.Type;

/** What svn leaves next to a file in conflict: both versions, the base and rejected properties. */
const CONFLICT_LEFTOVER = /\.(?:mine|working|prej|(?:merge-(?:left|right)\.)?r\d+)$/;
const FOLDER_CONFLICT_LEFTOVER = /(?:^|\/)dir_conflicts(?:\.\d+)?\.prej$/;

/** Without the files svn wrote for a conflict. Resolving it deletes them; nobody should add them. */
export function withoutConflictLeftovers<Entry extends Pick<WorkingCopyEntry, "path" | "status">>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const conflicted = new Set(
    entries.filter((entry) => entry.status === "conflicted").map((entry) => entry.path),
  );
  if (conflicted.size === 0) return entries;
  return entries.filter(
    (entry) =>
      entry.status !== "unversioned" ||
      !(
        FOLDER_CONFLICT_LEFTOVER.test(entry.path) ||
        conflicted.has(entry.path.replace(CONFLICT_LEFTOVER, ""))
      ),
  );
}
