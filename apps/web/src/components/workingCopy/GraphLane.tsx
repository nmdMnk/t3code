import type {
  RevisionGraphRow,
  RevisionLaneColor,
} from "@t3tools/client-runtime/state/revision-graph";

const COLUMN = 11;
const HEIGHT = 28;
const MIDDLE = HEIGHT / 2;
/** Of the arcs that take a line to another column. */
const RADIUS = 5;
// Past these the lines would leave no room for the message.
const MAX_COLUMNS = 12;

const NAMED_COLORS = {
  current: "var(--info)",
  upstream: "var(--color-purple-400)",
  base: "var(--color-orange-500)",
};
const OTHER_COLORS = [
  "var(--color-amber-400)",
  "var(--color-pink-600)",
  "var(--color-teal-500)",
  "var(--color-violet-400)",
  "var(--color-yellow-700)",
];

export const laneColor = (color: RevisionLaneColor) =>
  typeof color === "number" ? OTHER_COLORS[color % OTHER_COLORS.length] : NAMED_COLORS[color];

const xOf = (column: number) => COLUMN * column + COLUMN / 2 + 1;
const widthOf = (columns: number) => COLUMN * Math.min(columns, MAX_COLUMNS) + 2;

/** Down from the top, across and down again to the bottom. */
const shifted = (from: number, to: number) =>
  `M ${xOf(from)} 0 V ${MIDDLE - RADIUS} A ${RADIUS} ${RADIUS} 0 0 1 ${xOf(from) - RADIUS} ${MIDDLE} H ${xOf(to) + RADIUS} A ${RADIUS} ${RADIUS} 0 0 0 ${xOf(to)} ${MIDDLE + RADIUS} V ${HEIGHT}`;

/** The lines beside a revision, and its dot: a ring for the one checked out, a double one for merges. */
export function RevisionLane({ row }: { readonly row: RevisionGraphRow }) {
  const { revision, column, color, above, below } = row;
  const x = xOf(column);
  const isCurrent = revision.refs.some((ref) => ref.kind === "current");
  const lines: Array<{ readonly path: string; readonly color: RevisionLaneColor }> = [];
  let next = 0;
  for (const [index, lane] of above.entries()) {
    if (lane.to === revision.id) {
      if (index === column) {
        lines.push({ path: `M ${x} 0 V ${MIDDLE}`, color: lane.color });
        if (revision.parents.length > 0) next += 1;
      } else {
        // Another branch started here, so its line ends at the dot.
        lines.push({
          path: `M ${xOf(index)} 0 V ${MIDDLE - RADIUS} A ${RADIUS} ${RADIUS} 0 0 1 ${xOf(index) - RADIUS} ${MIDDLE} H ${x}`,
          color: lane.color,
        });
      }
      continue;
    }
    lines.push({
      path: index === next ? `M ${xOf(index)} 0 V ${HEIGHT}` : shifted(index, next),
      color: lane.color,
    });
    next += 1;
  }
  if (revision.parents.length > 0) lines.push({ path: `M ${x} ${MIDDLE} V ${HEIGHT}`, color });
  const merged = revision.parents.length - 1;
  for (let index = below.length - merged; merged > 0 && index < below.length; index += 1) {
    const to = xOf(index);
    lines.push({
      path: `M ${x} ${MIDDLE} H ${to - RADIUS} A ${RADIUS} ${RADIUS} 0 0 1 ${to} ${MIDDLE + RADIUS} V ${HEIGHT}`,
      color: below[index]!.color,
    });
  }
  const width = widthOf(Math.max(above.length, below.length, column + 1));
  const stroke = laneColor(color);
  return (
    <svg aria-hidden width={width} height={HEIGHT} className="shrink-0" fill="none">
      {lines.map((line) => (
        <path key={line.path} d={line.path} stroke={laneColor(line.color)} strokeWidth={1.5} />
      ))}
      {isCurrent || merged > 0 ? (
        <circle
          cx={x}
          cy={MIDDLE}
          r={isCurrent ? 4.25 : 4}
          stroke={stroke}
          strokeWidth={isCurrent ? 2 : 1.5}
          className="fill-background"
        />
      ) : null}
      {isCurrent ? null : <circle cx={x} cy={MIDDLE} r={merged > 0 ? 1.75 : 3.5} fill={stroke} />}
    </svg>
  );
}

/** The lines that go on beside what an open revision lists under it. */
export function PassingLanes({ row }: { readonly row: RevisionGraphRow }) {
  return (
    <span
      aria-hidden
      className="relative shrink-0 self-stretch overflow-hidden"
      style={{ width: widthOf(Math.max(row.below.length, 1)) }}
    >
      {row.below.map((lane, index) => (
        <span
          // A lane has no identity beyond its column.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          className="absolute inset-y-0 w-[1.5px]"
          style={{ left: xOf(index) - 0.75, backgroundColor: laneColor(lane.color) }}
        />
      ))}
    </span>
  );
}
