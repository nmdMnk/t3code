import type {
  WorkingCopyEntry,
  WorkingCopyEntryStatus,
  WorkingCopyRevision,
  WorkingCopyRevisionFile,
} from "@t3tools/contracts/workingCopy";

export type SvnStatusEntry = Omit<WorkingCopyEntry, "kind" | "staged">;

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export const decodeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (match, hex, decimal, name) =>
    hex
      ? String.fromCodePoint(Number.parseInt(hex, 16))
      : decimal
        ? String.fromCodePoint(Number.parseInt(decimal, 10))
        : (XML_ENTITIES[name] ?? match),
  );

const attributesOf = (tag: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Array.from(tag.matchAll(/([\w-]+)="([^"]*)"/g), ([, name, value]) => [name, decodeXml(value!)]),
  );

const slashed = (path: string) => path.replaceAll("\\", "/");

const statusOf = (
  item: string | undefined,
  propertiesModified: boolean,
): WorkingCopyEntryStatus | null => {
  switch (item) {
    case "modified":
    case "added":
    case "deleted":
    case "replaced":
    case "missing":
    case "conflicted":
    case "obstructed":
    case "incomplete":
    case "unversioned":
      return item;
    case "merged":
      return "modified";
    default:
      return propertiesModified ? "modified" : null;
  }
};

/** Reads `svn status --xml`. Only its own regular output, not XML in general. */
export function parseSvnStatus(xml: string, windowsPaths: boolean): ReadonlyArray<SvnStatusEntry> {
  const toPath = windowsPaths ? slashed : (path: string) => path;
  const externals: string[] = [];
  const entries: SvnStatusEntry[] = [];
  let changelist: string | null = null;
  let path = "";
  // Held back until its lock is read, because a file can be listed for that alone.
  let unchanged: SvnStatusEntry | null = null;
  for (const [tag, name] of xml.matchAll(/<(\/?[\w-]+)(?:\s+[\w-]+="[^"]*")*\s*\/?>/g)) {
    if (name === "changelist") changelist = attributesOf(tag).name ?? null;
    else if (name === "/changelist") changelist = null;
    else if (name === "entry") path = toPath(attributesOf(tag).path ?? "");
    else if (name === "lock") {
      if (unchanged !== null) entries.push(unchanged);
      unchanged = null;
      const last = entries.at(-1);
      if (last?.path === path) entries[entries.length - 1] = { ...last, locked: true };
    } else if (name === "wc-status") {
      unchanged = null;
      const attributes = attributesOf(tag);
      if (attributes.item === "external") {
        externals.push(path);
        continue;
      }
      const treeConflict = attributes["tree-conflicted"] === "true";
      const propertiesModified =
        attributes.props === "modified" || attributes.props === "conflicted";
      const status =
        treeConflict || attributes.props === "conflicted"
          ? "conflicted"
          : statusOf(attributes.item, propertiesModified);
      const entry: SvnStatusEntry = {
        path,
        status: status ?? "unchanged",
        propertiesModified,
        treeConflict,
        movedFrom: attributes["moved-from"] ? toPath(attributes["moved-from"]) : null,
        movedTo: attributes["moved-to"] ? toPath(attributes["moved-to"]) : null,
        changelist,
        locked: false,
        external: null,
      };
      if (status === null && changelist === null) unchanged = entry;
      else entries.push(entry);
    }
  }
  // An external may hold others, and the innermost one owns the entry.
  externals.sort((left, right) => right.length - left.length);
  return entries.map((entry) => {
    const external = externals.find(
      (folder) => entry.path === folder || entry.path.startsWith(`${folder}/`),
    );
    return external === undefined ? entry : { ...entry, external };
  });
}

export function parseSvnInfo(xml: string): {
  location: string;
  revision: string;
  /** URL of the repository's root, percent-encoded. */
  root: string;
  /** The folder that was checked out, which can be above the one asked about. */
  checkout: string;
} {
  const text = (element: string) =>
    decodeXml(new RegExp(`<${element}>([^<]*)</${element}>`).exec(xml)?.[1] ?? "");
  const encoded = text("relative-url") || text("url");
  let location = encoded;
  try {
    location = decodeURIComponent(encoded);
  } catch {
    // A name that is not UTF-8 stays percent-encoded.
  }
  return {
    location,
    revision: /<entry\b[^>]*\brevision="(\d+)"/.exec(xml)?.[1] ?? "",
    root: text("root"),
    checkout: text("wcroot-abspath"),
  };
}

export type SvnRevision = Pick<WorkingCopyRevision, "author" | "date" | "message"> & {
  readonly revision: number;
};

const readLogEntry = (revision: string, body: string): SvnRevision => {
  const text = (element: string) =>
    decodeXml(new RegExp(`<${element}>([^<]*)</${element}>`).exec(body)?.[1] ?? "");
  return {
    revision: Number(revision),
    author: text("author"),
    date: text("date"),
    message: text("msg").replaceAll("\r", "").trim(),
  };
};

/** Reads `svn log --xml`, in the order svn printed it. */
export const parseSvnLog = (xml: string): ReadonlyArray<SvnRevision> =>
  Array.from(
    xml.matchAll(/<logentry\s+revision="(\d+)">([^]*?)<\/logentry>/g),
    ([, revision, body]) => readLogEntry(revision!, body!),
  );

/**
 * Reads `svn log --xml --use-merge-history` as one flat list, without the revisions a merge undid.
 * After a merge in a merge svn closes one entry too many, so what is inside what cannot be told.
 */
export const parseSvnMergeLog = (xml: string): ReadonlyArray<SvnRevision> =>
  Array.from(xml.matchAll(/<logentry\b([^>]*)>([^]*?)(?=<\/?logentry\b)/g), ([, tag, body]) => ({
    attributes: attributesOf(tag!),
    body: body!,
  })).flatMap(({ attributes, body }) =>
    attributes["reverse-merge"] === "true" ? [] : [readLogEntry(attributes.revision ?? "0", body)],
  );

/** Whose revisions were merged into a folder: `svn propget --xml --show-inherited-props`. */
export function parseSvnMergeSources(xml: string): {
  /** The folder or URL that has the property, which a folder in it inherits. */
  readonly owner: string;
  readonly sources: ReadonlyArray<{
    readonly path: string;
    readonly ranges: ReadonlyArray<readonly [first: number, last: number]>;
  }>;
} | null {
  const found = Array.from(
    xml.matchAll(/<target\s([^>]*)>\s*<(?:inherited_)?property\b[^>]*>([^<]*)</g),
  ).at(-1);
  if (found === undefined) return null;
  const sources = decodeXml(found[2]!)
    .split(/\r?\n/)
    .flatMap((line) => {
      const [, path, revisions] = /^(\/.*):([\d,*-]+)$/.exec(line.trim()) ?? [];
      if (path === undefined || revisions === undefined) return [];
      const ranges = revisions.split(",").map((range) => {
        const [first, last] = range.replace("*", "").split("-").map(Number);
        return [first!, last ?? first!] as const;
      });
      return [{ path, ranges }];
    });
  return sources.length === 0 ? null : { owner: attributesOf(found[1]!).path ?? "", sources };
}

const REVISION_FILE_STATUS = {
  A: "added",
  D: "deleted",
  M: "modified",
  R: "replaced",
} as const;

/** The changed paths in `svn log --xml --verbose` of one revision. */
export const parseSvnLogFiles = (xml: string): ReadonlyArray<WorkingCopyRevisionFile> =>
  Array.from(xml.matchAll(/<path(\s[^>]*)>([^<]*)<\/path>/g), ([, tag, path]) => {
    const { action, kind, "copyfrom-path": copiedFrom } = attributesOf(tag!);
    return {
      path: decodeXml(path!),
      kind: kind === "dir" ? ("directory" as const) : ("file" as const),
      status: REVISION_FILE_STATUS[action as keyof typeof REVISION_FILE_STATUS] ?? "modified",
      copiedFrom: copiedFrom ?? null,
    };
  }).sort((left, right) => (left.path < right.path ? -1 : 1));

export type SvnFileChange = "new" | "deleted" | "change";

export const patchHeader = (
  path: string,
  change: SvnFileChange,
  previousPath: string | null = null,
) =>
  [
    `diff --git a/${previousPath ?? path} b/${path}`,
    ...(change === "new" ? ["new file mode 100644"] : []),
    ...(change === "deleted" ? ["deleted file mode 100644"] : []),
    ...(previousPath === null
      ? []
      : ["similarity index 90%", `rename from ${previousPath}`, `rename to ${path}`]),
    "",
  ].join("\n");

export const patchFileNames = (
  path: string,
  change: SvnFileChange,
  previousPath: string | null = null,
) =>
  [
    change === "new" ? "--- /dev/null" : `--- a/${previousPath ?? path}`,
    change === "deleted" ? "+++ /dev/null" : `+++ b/${path}`,
    "",
  ].join("\n");

/** The patch of a file with no lines to show, such as a binary one or one that only moved. */
export const contentlessPatch = (
  path: string,
  change: SvnFileChange,
  previousPath: string | null,
  binary: boolean,
) =>
  binary
    ? `${patchHeader(path, change, previousPath)}Binary files a/${previousPath ?? path} and b/${path} differ\n`
    : previousPath === null
      ? patchHeader(path, change)
      : patchHeader(path, change, previousPath).replace("index 90%", "index 100%");

export interface SvnDiffSection {
  /** This file's part of the output. */
  readonly text: string;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * Splits an `svn diff` by file. svn writes names in the system code page, so one that did not
 * survive it is looked up among `paths`.
 */
export function splitSvnDiff(
  output: string,
  paths: ReadonlyArray<string>,
): ReadonlyMap<string, SvnDiffSection> {
  const files: { path: string; lines: string[]; additions: number; deletions: number }[] = [];
  let before = 0;
  let after = 0;
  for (const line of output.split("\n")) {
    let file = files.at(-1);
    if (file !== undefined && (before > 0 || after > 0)) {
      if (line.startsWith("-")) {
        before -= 1;
        file.deletions += 1;
      } else if (line.startsWith("+")) {
        after -= 1;
        file.additions += 1;
      } else if (!line.startsWith("\\")) {
        before -= 1;
        after -= 1;
      }
    } else {
      const header = HUNK.exec(line);
      if (header !== null) {
        before = Number(header[2] ?? 1);
        after = Number(header[4] ?? 1);
      } else if (line.startsWith("Index: ")) {
        file = { path: slashed(line.slice(7).trimEnd()), lines: [], additions: 0, deletions: 0 };
        files.push(file);
      }
    }
    file?.lines.push(line);
  }
  const sections = new Map<string, SvnDiffSection>();
  const known = new Set(paths);
  const garbled = paths.filter((path) => !PLAIN_NAME.test(path));
  // svn repeats what is under a deleted or copied folder when both are asked for.
  for (const { path, lines, ...counts } of files) {
    const matches = (candidate: string) =>
      !sections.has(candidate) &&
      new RegExp(
        `^${candidate
          .split(/[^ -~]+/)
          .map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
          .join(".+")}$`,
      ).test(path);
    const name =
      known.has(path) || (PLAIN_NAME.test(path) && !path.includes("{U+"))
        ? path
        : (garbled.find(matches) ?? path);
    sections.set(name, { ...counts, text: lines.join("\n") });
  }
  return sections;
}

const PLAIN_NAME = /^[ -~]*$/;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Turns the `svn diff` of one file into a Git-style patch. The headers are rebuilt because svn
 * writes them in the system code page. Hunks are read by their line counts, so file content that
 * looks like a header stays content, and one cut off by the output limit is left out.
 */
export function parseSvnFileDiff(
  output: string,
  path: string,
  /** What the status or the log says of the file; without it the hunks tell. */
  known: { readonly change?: SvnFileChange; readonly previousPath?: string | null } = {},
): { readonly patch: string; readonly properties: string | null; readonly binary: boolean } {
  const lines = output.split("\n");
  const hunks: string[] = [];
  let change = known.change ?? "change";
  let index = lines.findIndex((line) => HUNK.test(line));
  const preamble = lines.slice(0, index < 0 ? undefined : index);
  while (index >= 0 && index < lines.length) {
    const header = HUNK.exec(lines[index]!);
    if (header === null) break;
    let before = Number(header[2] ?? 1);
    let after = Number(header[4] ?? 1);
    if (known.change === undefined) {
      if (header[1] === "0" && before === 0) change = "new";
      if (header[3] === "0" && after === 0) change = "deleted";
    }
    let end = index + 1;
    while (end < lines.length && (before > 0 || after > 0 || lines[end]!.startsWith("\\"))) {
      const mark = lines[end]![0];
      if (mark === "-") before -= 1;
      else if (mark === "+") after -= 1;
      else if (mark !== "\\") {
        before -= 1;
        after -= 1;
      }
      end += 1;
    }
    if (before > 0 || after > 0) break;
    hunks.push(`${header[0]}\n`, ...lines.slice(index + 1, end).map((line) => `${line}\n`));
    index = end;
  }
  const rest = index < 0 ? preamble : lines.slice(index);
  const propertiesAt = rest.findIndex((line) => line.startsWith("Property changes on: "));
  const properties =
    propertiesAt < 0
      ? null
      : // After the title line and its underscores.
        rest
          .slice(propertiesAt + 2)
          .join("\n")
          .replaceAll("\r", "")
          .trim();
  return {
    patch:
      hunks.length === 0
        ? ""
        : patchHeader(path, change, known.previousPath) +
          patchFileNames(path, change, known.previousPath) +
          hunks.join(""),
    properties: properties || null,
    binary:
      hunks.length === 0 && preamble.some((line) => line.startsWith("Cannot display: file marked")),
  };
}

/** The patch that adds or deletes a whole file, for one `svn diff` leaves out. */
export function wholeFilePatch(
  path: string,
  content: string,
  change: "new" | "deleted" = "new",
): string {
  if (content === "") return "";
  const complete = content.endsWith("\n");
  const lines = (complete ? content.slice(0, -1) : content).split("\n");
  const [range, mark] =
    change === "new" ? [`-0,0 +1,${lines.length}`, "+"] : [`-1,${lines.length} +0,0`, "-"];
  return `${patchHeader(path, change)}${patchFileNames(path, change)}@@ ${range} @@\n${lines
    .map((line) => `${mark}${line}\n`)
    .join("")}${complete ? "" : "\\ No newline at end of file\n"}`;
}
