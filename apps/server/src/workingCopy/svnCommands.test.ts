import { describe, expect, it } from "vite-plus/test";

import { planSvnCommit, splitSvnTargets, svnFailureDetail } from "./svnCommands.ts";
import type { SvnStatusEntry } from "./svnOutput.ts";

const entry = (
  path: string,
  status: SvnStatusEntry["status"],
  rest: Partial<SvnStatusEntry> = {},
): SvnStatusEntry => ({
  path,
  status,
  propertiesModified: false,
  treeConflict: false,
  movedFrom: null,
  movedTo: null,
  changelist: null,
  locked: false,
  external: null,
  ...rest,
});

describe("planSvnCommit", () => {
  it("takes what svn demands along and nothing else", () => {
    const entries = [
      entry("new", "added"),
      entry("new/sub", "added"),
      entry("new/sub/a.txt", "added"),
      entry("new/sub/b.txt", "added"),
      entry("old.txt", "deleted", { movedTo: "moved.txt" }),
      entry("moved.txt", "added", { movedFrom: "old.txt" }),
      entry("other.txt", "modified"),
    ];
    const [paths] = planSvnCommit(entries, new Set(["new/sub/a.txt", "moved.txt"]));
    expect(new Set(paths)).toEqual(
      new Set(["new", "new/sub", "new/sub/a.txt", "moved.txt", "old.txt"]),
    );
  });

  it("commits a folder added whole and each external on its own, the main copy last", () => {
    const entries = [
      entry("main.txt", "modified"),
      entry("lib", "added"),
      entry("lib/a.txt", "added"),
      entry("Plugins/X/x.txt", "modified", { external: "Plugins/X" }),
    ];
    expect(
      planSvnCommit(entries, new Set(["main.txt", "lib", "Plugins/X/x.txt"]), new Set(["lib"])),
    ).toEqual([["Plugins/X/x.txt"], ["main.txt", "lib", "lib/a.txt"]]);
  });
});

it("keeps names a targets file would corrupt on the command line", () => {
  expect(splitSvnTargets(["-dash", "a b/c@2x.txt", "è.txt", " lead"])).toEqual({
    file: "-dash\na b/c@2x.txt@\n",
    args: ["è.txt", " lead"],
  });
});

it("explains known failures and keeps a hook's own words", () => {
  expect(svnFailureDetail("svn: E155011: Commit failed (details follow):\r\n")).toContain("Update");
  expect(
    svnFailureDetail(
      "svn: E165001: Commit failed (details follow):\r\nsvn: E165001: Commit blocked by pre-commit hook:\r\nAdd a ticket number\r\n",
    ),
  ).toBe("Commit blocked by pre-commit hook:\nAdd a ticket number");
});
