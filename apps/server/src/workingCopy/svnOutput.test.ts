import { describe, expect, it } from "vite-plus/test";

import {
  wholeFilePatch,
  splitSvnDiff,
  parseSvnFileDiff,
  parseSvnInfo,
  parseSvnLog,
  parseSvnLogFiles,
  parseSvnStatus,
} from "./svnOutput.ts";

const entry = (path: string, attributes: string) =>
  `<entry\n   path="${path}">\n<wc-status\n   ${attributes}>\n</wc-status>\n</entry>\n`;

describe("parseSvnStatus", () => {
  it("keeps changelists, moves, conflicts and externals apart", () => {
    const entries = parseSvnStatus(
      [
        '<status>\n<target\n   path=".">\n',
        entry("lib", 'props="none"\n   item="external"'),
        entry("sub dir\\è&amp;@2.txt", 'item="modified"\n   revision="2"\n   props="none"'),
        entry("props.txt", 'item="normal"\n   props="modified"'),
        entry("locked", 'item="normal"\n   wc-locked="true"\n   props="none"'),
        entry("old.txt", 'moved-to="dir\\new.txt"\n   item="deleted"\n   props="none"'),
        entry("tree", 'item="normal"\n   tree-conflicted="true"\n   props="none"'),
        entry("lib\\inner.txt", 'item="unversioned"\n   props="none"'),
        entry("library.txt", 'item="unversioned"\n   props="none"'),
        '</target>\n<changelist\n   name="My &lt;list&gt;">\n',
        entry("listed.txt", 'item="modified"\n   props="none"'),
        "</changelist>\n</status>",
      ].join(""),
      true,
    );
    expect(
      entries.map(({ path, status, changelist, external, movedTo }) => [
        path,
        status,
        changelist,
        external,
        movedTo,
      ]),
    ).toEqual([
      ["sub dir/è&@2.txt", "modified", null, null, null],
      ["props.txt", "modified", null, null, null],
      ["old.txt", "deleted", null, null, "dir/new.txt"],
      ["tree", "conflicted", null, null, null],
      ["lib/inner.txt", "unversioned", null, "lib", null],
      ["library.txt", "unversioned", null, null, null],
      ["listed.txt", "modified", "My <list>", null, null],
    ]);
  });
});

it("lists unchanged files only for their lock or changelist", () => {
  const lock = "<lock>\n<token>t</token>\n</lock>\n</wc-status>";
  const locked = (path: string, attributes: string) =>
    entry(path, attributes).replace("</wc-status>", lock);
  const entries = parseSvnStatus(
    [
      entry("dir", 'item="normal"\n   wc-locked="true"\n   props="none"'),
      locked("a", 'item="normal"\n   props="none"'),
      locked("b", 'item="modified"\n   props="none"'),
      '<changelist\n   name="K">\n',
      entry("c", 'item="normal"\n   props="none"'),
      "</changelist>",
    ].join(""),
    true,
  );
  expect(entries.map(({ path, status, locked }) => [path, status, locked])).toEqual([
    ["a", "unchanged", true],
    ["b", "modified", true],
    ["c", "unchanged", false],
  ]);
});

it("reads revisions and their files from svn log", () => {
  const xml =
    '<log>\n<logentry\n   revision="4">\n<author>ann</author>\n<date>2026-12-30T00:33:52.306952Z</date>\n<paths>\n<path\n   kind="file"\n   copyfrom-path="/trunk/b"\n   copyfrom-rev="3"\n   action="A">/trunk/b &amp; c</path>\n<path\n   kind="dir"\n   action="D">/trunk/a</path>\n</paths>\n<msg>one &lt;two&gt;\n\nbody</msg>\n</logentry>\n<logentry\n   revision="1">\n<msg></msg>\n</logentry>\n</log>';
  expect(parseSvnLog(xml)).toEqual([
    {
      revision: 4,
      author: "ann",
      date: "2026-12-30T00:33:52.306952Z",
      message: "one <two>\n\nbody",
    },
    { revision: 1, author: "", date: "", message: "" },
  ]);
  expect(parseSvnLogFiles(xml)).toEqual([
    { path: "/trunk/a", kind: "directory", status: "deleted", copiedFrom: null },
    { path: "/trunk/b & c", kind: "file", status: "added", copiedFrom: "/trunk/b" },
  ]);
});

it("reads the location and revision from svn info", () => {
  expect(
    parseSvnInfo(
      '<info>\n<entry\n   path="."\n   revision="42"\n   kind="dir">\n<relative-url>^/trunk/a%20b</relative-url>\n<commit\n   revision="7">\n',
    ),
  ).toMatchObject({ location: "^/trunk/a b", revision: "42" });
});

describe("parseSvnFileDiff", () => {
  const header =
    "Index: a.txt\r\n=====\r\n--- a.txt\t(revision 2)\r\n+++ a.txt\t(working copy)\r\n";

  it("keeps content that looks like a header and separates properties", () => {
    expect(
      parseSvnFileDiff(
        `${header}@@ -1,2 +1,2 @@\r\n Property changes on: x\n--- gone\n+++ here\n\\ No newline at end of file\n\r\nProperty changes on: a.txt\r\n____\r\nAdded: foo\r\n## -0,0 +1 ##\r\n+bar\r\n`,
        "dir/a.txt",
      ),
    ).toEqual({
      patch:
        "diff --git a/dir/a.txt b/dir/a.txt\n--- a/dir/a.txt\n+++ b/dir/a.txt\n@@ -1,2 +1,2 @@\n Property changes on: x\n--- gone\n+++ here\n\\ No newline at end of file\n",
      properties: "Added: foo\n## -0,0 +1 ##\n+bar",
      binary: false,
    });
  });

  it("drops a hunk the output limit cut off", () => {
    const { patch } = parseSvnFileDiff(
      `${header}@@ -1 +1 @@\r\n-a\n+b\n@@ -9,3 +9,3 @@\r\n c\n-d`,
      "a.txt",
    );
    expect(patch.match(/^@@/gm)).toHaveLength(1);
  });

  it("recognizes binary files", () => {
    expect(
      parseSvnFileDiff(
        "Index: a.bin\r\n====\r\nCannot display: file marked as a binary type.\r\nsvn:mime-type = application/octet-stream\r\n",
        "a.bin",
      ),
    ).toEqual({ patch: "", properties: null, binary: true });
  });
});

it("shows an unversioned file as all new", () => {
  expect(wholeFilePatch("n.txt", "a\nb")).toBe(
    "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n",
  );
});

describe("splitSvnDiff", () => {
  it("reads hunks by their counts, so content that looks like a header is content", () => {
    const output = [
      "Index: dir\\one.txt",
      "===================================================================",
      "--- dir\\one.txt\t(revision 1)",
      "+++ dir\\one.txt\t(working copy)",
      "@@ -1,2 +1,3 @@",
      " same",
      "--- gone",
      "+Index: two.txt",
      "+++ added",
      "\\ No newline at end of file",
      "Index: image.png",
      "===================================================================",
      "Cannot display: file marked as a binary type.",
      "Property changes on: image.png",
      "## -0,0 +1 ##",
      "+*",
      "Index: perch\ufffd.txt",
      "===================================================================",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    const sections = splitSvnDiff(output, ["image.png", "perch\u00e9.txt", "dir/one.txt"]);
    expect(
      [...sections].map(([path, { additions, deletions }]) => [path, additions, deletions]),
    ).toEqual([
      ["dir/one.txt", 2, 1],
      ["image.png", 0, 0],
      ["perch\u00e9.txt", 1, 1],
    ]);
    expect(parseSvnFileDiff(sections.get("image.png")!.text, "image.png").binary).toBe(true);
  });
});
