import type { WorkingCopyLogResult } from "@t3tools/contracts/workingCopy";

import type { SvnRevision } from "./svnOutput.ts";

/** The branch a folder is on, or the folder's own name where the repository has no branches. */
export function svnBranchLabel(location: string): string {
  const path = location.replace(/^\^\//, "");
  const branch = /(?:^|\/)(?:(trunk)|(?:branches|tags)\/([^/]+))(?:\/|$)/.exec(path);
  return branch?.[1] ?? branch?.[2] ?? (path.split("/").at(-1) || "/");
}

/** A line of revisions that a merge brought in, newest first. */
export interface SvnSideLine {
  readonly revisions: ReadonlyArray<SvnRevision>;
  /** The merged revision after the last one, when a longer list would have it. */
  readonly next: number | null;
}

// More would bury the folder's own line.
const MAX_SIDE_REVISIONS = 1_000;

/**
 * What merges brought into the listed revisions, one line for each branch, and what each merge is
 * linked to. `withMerged` is the same log read from the oldest revision with what was merged in: svn
 * lists a revision once, after the first merge it comes to.
 */
export function svnSideLines(
  log: { readonly revisions: ReadonlyArray<SvnRevision>; readonly hasMore: boolean },
  withMerged: ReadonlyArray<SvnRevision>,
  branchOf: (revision: number) => string | undefined,
): {
  readonly lines: ReadonlyArray<SvnSideLine>;
  readonly links: ReadonlyMap<number, ReadonlyArray<number>>;
} {
  const own = new Set(log.revisions.map(({ revision }) => revision));
  const oldest = log.hasMore ? (log.revisions.at(-1)?.revision ?? 0) : 0;
  const seen = new Set(own);
  const merges = new Map<number, Map<string, SvnRevision[]>>();
  let merge = 0;
  for (const entry of withMerged) {
    const { revision } = entry;
    if (own.has(revision)) merge = Math.max(merge, revision);
    if (seen.has(revision) || revision > merge) continue;
    seen.add(revision);
    const branches = merges.get(merge) ?? new Map<string, SvnRevision[]>();
    merges.set(merge, branches);
    const branch = branchOf(revision) ?? "";
    branches.set(branch, [...(branches.get(branch) ?? []), entry]);
  }
  const lines: SvnSideLine[] = [];
  const links = new Map<number, ReadonlyArray<number>>();
  let left = MAX_SIDE_REVISIONS;
  for (const [revision, branches] of merges) {
    const merged = [...branches.values()].map((line) =>
      line.toSorted((a, b) => b.revision - a.revision),
    );
    links.set(
      revision,
      merged.map((line) => line[0]!.revision),
    );
    for (const line of merged) {
      const shown = line.filter((entry) => entry.revision > oldest).slice(0, left);
      left -= shown.length;
      if (shown.length > 0) {
        lines.push({ revisions: shown, next: line[shown.length]?.revision ?? null });
      }
    }
  }
  return { lines, links };
}

/** A folder's SVN history as a graph: its own line, and beside it what merges brought in. */
export function svnLogResult(
  log: { readonly revisions: ReadonlyArray<SvnRevision>; readonly hasMore: boolean },
  incoming: ReadonlyArray<number>,
  branch: string,
  side: ReturnType<typeof svnSideLines> = { lines: [], links: new Map() },
  /** For the last revision of a side line, the one it was made on. */
  origins: ReadonlyMap<number, number> = new Map(),
): WorkingCopyLogResult {
  const missing = new Set(incoming);
  const current = log.revisions.find(({ revision }) => !missing.has(revision))?.revision;
  const newest = log.revisions[0]?.revision;
  const parents = new Map<number, ReadonlyArray<number>>();
  for (const [index, { revision }] of log.revisions.entries()) {
    // The line goes on to a revision that a longer list would have.
    const next = log.revisions[index + 1]?.revision ?? (log.hasMore ? 0 : undefined);
    parents.set(revision, next === undefined ? [] : [next]);
  }
  const listed = new Set([
    ...parents.keys(),
    ...side.lines.flatMap((line) => line.revisions.map(({ revision }) => revision)),
  ]);
  const oldest = log.revisions.at(-1)?.revision ?? 0;
  for (const line of side.lines) {
    for (const [index, { revision }] of line.revisions.entries()) {
      const next = line.revisions[index + 1]?.revision ?? line.next ?? origins.get(revision);
      const isReachable =
        next !== undefined &&
        (listed.has(next) || next === line.next || (log.hasMore && next < oldest));
      parents.set(revision, isReachable ? [next] : []);
    }
  }
  const idOf = (revision: number) => `r${revision}`;
  return {
    revisions: [...log.revisions, ...side.lines.flatMap((line) => line.revisions)]
      .toSorted((a, b) => b.revision - a.revision)
      .map(({ revision, author, date, message }) => {
        const madeOn = parents.get(revision) ?? [];
        return {
          author,
          date,
          message,
          id: idOf(revision),
          label: idOf(revision),
          // The first parent goes on the revision's own line, so a merge needs one.
          parents: (madeOn.length === 0
            ? []
            : [...new Set([...madeOn, ...(side.links.get(revision) ?? [])])]
          ).map(idOf),
          refs: [
            ...(revision === current ? [{ name: branch, kind: "current" as const }] : []),
            ...(revision === newest ? [{ name: "HEAD", kind: "base" as const }] : []),
          ],
        };
      }),
    incoming: incoming.map(idOf),
    hasMore: log.hasMore,
  };
}
