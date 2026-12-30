import type { WorkingCopyLogResult, WorkingCopyRevision } from "@t3tools/contracts/workingCopy";

/** What a line stands for, or the turn it takes in the palette for lines without a name. */
export type RevisionLaneColor = "current" | "upstream" | "base" | number;

export interface RevisionLane {
  /** The revision the line leads down to. */
  readonly to: string;
  readonly color: RevisionLaneColor;
}

/** One revision and the lines beside it, each at the column of its place in the list. */
export interface RevisionGraphRow {
  readonly revision: WorkingCopyRevision;
  readonly isIncoming: boolean;
  readonly column: number;
  readonly color: RevisionLaneColor;
  /** The lines that come in from the row above, and those that go on to the next one. */
  readonly above: ReadonlyArray<RevisionLane>;
  readonly below: ReadonlyArray<RevisionLane>;
}

/**
 * Lays revisions out as VS Code does: the first line to reach a revision goes on to the one it was
 * made on, others end there, and each further parent of a merge starts a line on the right.
 *
 * With `linear`, for SVN and for single files, the color of the folder's own line tells what is still
 * to come. Only what SVN merges brought in gets lines beside it.
 */
export function layOutRevisions(
  log: WorkingCopyLogResult,
  options: { readonly linear: boolean },
): ReadonlyArray<RevisionGraphRow> {
  const incoming = new Set(log.incoming);
  const byId = new Map(log.revisions.map((revision) => [revision.id, revision]));
  const ownLine = new Set<string>();
  for (let next = log.revisions[0]; next && !ownLine.has(next.id);) {
    ownLine.add(next.id);
    next = byId.get(next.parents[0] ?? "");
  }
  const namedColor = (revision: WorkingCopyRevision | undefined): RevisionLaneColor | undefined => {
    if (revision === undefined) return undefined;
    if (options.linear) {
      if (!ownLine.has(revision.id)) return undefined;
      return incoming.has(revision.id) ? "base" : "current";
    }
    for (const { kind } of revision.refs) {
      if (kind === "current" || kind === "upstream" || kind === "base") return kind;
    }
    return undefined;
  };
  let unnamed = 0;
  let above: ReadonlyArray<RevisionLane> = [];
  return log.revisions.map((revision) => {
    const [first, ...merged] = revision.parents;
    const reached = above.findIndex((lane) => lane.to === revision.id);
    const column = reached === -1 ? above.length : reached;
    const color = namedColor(revision) ?? above[reached]?.color ?? unnamed++;
    const below = above.flatMap((lane, index) =>
      lane.to !== revision.id
        ? [lane]
        : index === column && first !== undefined
          ? [{ to: first, color }]
          : [],
    );
    if (reached === -1 && first !== undefined) below.push({ to: first, color });
    for (const parent of merged) {
      below.push({ to: parent, color: namedColor(byId.get(parent)) ?? unnamed++ });
    }
    const row = { revision, isIncoming: incoming.has(revision.id), column, color, above, below };
    above = below;
    return row;
  });
}
