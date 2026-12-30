import type { ReviewDiffChangeType, ReviewDiffFileStat } from "@t3tools/contracts/review";
import type { WorkingCopyRevisionFile } from "@t3tools/contracts/workingCopy";

import {
  contentlessPatch,
  parseSvnFileDiff,
  splitSvnDiff,
  type SvnDiffSection,
  type SvnStatusEntry,
} from "./svnOutput.ts";

/** One file of the Diff tab, as the Git driver describes it. */
export interface SvnReviewFile extends Omit<ReviewDiffFileStat, "fingerprint"> {
  readonly changeType: ReviewDiffChangeType;
  readonly patch: string;
  readonly truncated: boolean;
}

/** A longer patch is cut, as the Git driver does. */
const FILE_PATCH_MAX_CHARS = 1_000_000;

/** The status of a path, or of the nearest folder that has one: svn names those by the folder. */
export function nearestStatus<Status extends string>(
  statuses: ReadonlyMap<string, Status>,
  path: string,
): Status | undefined {
  for (let name = path; name !== ""; name = name.slice(0, Math.max(name.lastIndexOf("/"), 0))) {
    const status = statuses.get(name);
    if (status !== undefined) return status;
  }
  return undefined;
}

/** What a comparison of two trees says of a file, where no status does. */
export const comparedStatus = (section: string) =>
  /^--- .*\t\(nonexistent\)\r?$/m.test(section)
    ? "added"
    : /^\+\+\+ .*\t\(nonexistent\)\r?$/m.test(section)
      ? "deleted"
      : "modified";

/** Pairs what a move deleted with what it added, keyed by the new path. */
export function renamedFiles(
  entries: ReadonlyArray<SvnStatusEntry>,
  sections: ReadonlyMap<string, SvnDiffSection>,
): ReadonlyMap<string, string> {
  const moves = entries
    .flatMap(({ path, movedTo }) => (movedTo === null ? [] : [{ from: path, to: movedTo }]))
    .sort((left, right) => right.from.length - left.from.length);
  const renames = new Map<string, string>();
  for (const path of sections.keys()) {
    const move = moves.find(({ from }) => path === from || path.startsWith(`${from}/`));
    if (move === undefined) continue;
    const target = `${move.to}${path.slice(move.from.length)}`;
    if (sections.has(target)) renames.set(target, path);
  }
  return renames;
}

/** Null when there is nothing to show, such as a change of whitespace alone when that is hidden. */
export function reviewFileOf(
  path: string,
  section: SvnDiffSection,
  status: SvnStatusEntry["status"] | WorkingCopyRevisionFile["status"] | undefined,
  previousPath: string | null = null,
): SvnReviewFile | null {
  const change =
    previousPath !== null || status === "modified" || status === "conflicted"
      ? "change"
      : status === "deleted"
        ? "deleted"
        : undefined;
  const truncated = section.text.length > FILE_PATCH_MAX_CHARS;
  const parsed = parseSvnFileDiff(
    truncated ? section.text.slice(0, FILE_PATCH_MAX_CHARS) : section.text,
    path,
    { ...(change === undefined ? {} : { change }), previousPath },
  );
  // svn goes by the file's properties, so an asset without them comes as text.
  const binary = parsed.binary || parsed.patch.includes("\0");
  const patch = binary ? "" : parsed.patch;
  if (
    patch === "" &&
    !binary &&
    !truncated &&
    parsed.properties === null &&
    previousPath === null
  ) {
    return null;
  }
  const known = change ?? (status === "added" ? "new" : "change");
  const shown = patch === "" ? contentlessPatch(path, known, previousPath, binary) : patch;
  const mode = shown.split("\n", 2)[1];
  return {
    path,
    previousPath,
    changeType:
      previousPath !== null
        ? patch === "" && !binary
          ? "rename-pure"
          : "rename-changed"
        : mode?.startsWith("new file")
          ? "new"
          : mode?.startsWith("deleted file")
            ? "deleted"
            : "change",
    additions: binary ? 0 : section.additions,
    deletions: binary ? 0 : section.deletions,
    patch: shown,
    truncated,
  };
}

/** A file added or deleted whole. `binary` also stands for one too large to show. */
export function wholeReviewFile(
  path: string,
  changeType: "new" | "deleted",
  patch: string,
  binary = false,
): SvnReviewFile {
  const lines = splitSvnDiff(`Index: ${path}\n${patch}`, [path]).get(path);
  return {
    path,
    previousPath: null,
    changeType,
    additions: lines?.additions ?? 0,
    deletions: lines?.deletions ?? 0,
    patch: patch === "" ? contentlessPatch(path, changeType, null, binary) : patch,
    truncated: false,
  };
}
