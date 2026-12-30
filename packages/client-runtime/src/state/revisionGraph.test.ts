import type { WorkingCopyRevision } from "@t3tools/contracts/workingCopy";
import { assert, it } from "@effect/vitest";

import { layOutRevisions } from "./revisionGraph.ts";

const revision = (
  id: string,
  parents: ReadonlyArray<string>,
  ...kinds: ReadonlyArray<"current" | "upstream" | "base">
): WorkingCopyRevision => ({
  id,
  label: id,
  parents,
  refs: kinds.map((kind) => ({ name: kind, kind })),
  author: "",
  date: "",
  message: "",
});

it("gives a branch its own line beside the one it started from and joins them again", () => {
  const revisions = [
    revision("server", ["start"], "base"),
    revision("mine", ["merge"], "current"),
    revision("merge", ["start", "topic"]),
    revision("topic", ["start"]),
    revision("start", []),
  ];
  const rows = layOutRevisions({ revisions, incoming: [], hasMore: false }, { linear: false });
  assert.deepStrictEqual(
    rows.map((row) => [row.column, row.color, row.below.map((lane) => lane.color)]),
    [
      [0, "base", ["base"]],
      [1, "current", ["base", "current"]],
      [1, "current", ["base", "current", 0]],
      [2, 0, ["base", "current", 0]],
      [0, "base", []],
    ],
  );
});

it("tells what SVN merged in from the folder's own line", () => {
  const revisions = [
    revision("r5", ["r4", "r3"]),
    revision("r4", ["r1"]),
    revision("r3", ["r2"]),
    revision("r2", ["r1"]),
    revision("r1", []),
  ];
  const rows = layOutRevisions({ revisions, incoming: ["r5"], hasMore: false }, { linear: true });
  assert.deepStrictEqual(
    rows.map((row) => [row.column, row.color]),
    [
      [0, "base"],
      [0, "current"],
      [1, 0],
      [1, 0],
      [0, "current"],
    ],
  );
});

it("colors a single line by what is still to come", () => {
  const revisions = [revision("r3", ["r2"]), revision("r2", ["r1"]), revision("r1", [])];
  const rows = layOutRevisions({ revisions, incoming: ["r2"], hasMore: false }, { linear: true });
  assert.deepStrictEqual(
    rows.map((row) => [row.color, row.above.map((lane) => lane.color)]),
    [
      ["current", []],
      ["base", ["current"]],
      ["current", ["base"]],
    ],
  );
});
