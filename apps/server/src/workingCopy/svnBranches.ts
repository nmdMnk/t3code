import { decodeXml, type SvnStatusEntry } from "./svnOutput.ts";

/** Where a folder stands in a repository laid out as `trunk`, `branches` and `tags`. */
export interface SvnLayout {
  /** The folder that holds the three, from the repository's root; empty when that is the root. */
  readonly project: string;
  readonly kind: "trunk" | "branches" | "tags";
  /** That folder as the repository spells it. */
  readonly folder: string;
  /** What follows it: the branch's name, then the folder inside the branch. */
  readonly rest: ReadonlyArray<string>;
}

/** Null when the repository does not follow the usual layout, so its branches are unknown. */
export function svnLayoutOf(location: string): SvnLayout | null {
  const segments = location.replace(/^\^/, "").split("/").filter(Boolean);
  const index = segments.findIndex((segment) => /^(?:trunk|branches|tags)$/i.test(segment));
  if (index < 0) return null;
  const folder = segments[index]!;
  const kind = folder.toLowerCase() as SvnLayout["kind"];
  const rest = segments.slice(index + 1);
  // A checkout of all the branches is on none of them.
  if (kind !== "trunk" && rest.length === 0) return null;
  const project = segments.slice(0, index).map((segment) => `/${segment}`);
  return { project: project.join(""), kind, folder, rest };
}

/** The branch's name and the folder inside it. svn does not tell where one ends. */
export function splitBranchPath(
  layout: SvnLayout,
  known: ReadonlySet<string>,
): { readonly name: string; readonly inside: string } {
  if (layout.kind === "trunk") return { name: layout.folder, inside: pathOf(layout.rest) };
  const prefix = layout.kind === "tags" ? `${layout.folder}/` : "";
  for (let length = 1; length <= layout.rest.length; length += 1) {
    const name = layout.rest.slice(0, length).join("/");
    if (known.has(name)) return { name: prefix + name, inside: pathOf(layout.rest.slice(length)) };
  }
  return { name: prefix + layout.rest.join("/"), inside: "" };
}

const pathOf = (segments: ReadonlyArray<string>) =>
  segments.map((segment) => `/${segment}`).join("");

/** Why a branch cannot have the name; null when it can. */
export function branchNameError(name: string): string | null {
  const bad = name
    .split("/")
    .some((segment) => segment === "" || segment === "." || segment === "..");
  return bad || /[\\\x00-\x1f\x7f]/.test(name) ? "This is not a valid branch name." : null;
}

export interface SvnListedFolder {
  readonly entries: ReadonlyArray<{
    readonly name: string;
    readonly directory: boolean;
    /** The last one that changed it. */
    readonly revision: number;
  }>;
}

/** Reads `svn list --xml`, one item per listed folder, in the order they were asked for. */
export const parseSvnList = (xml: string): ReadonlyArray<SvnListedFolder> =>
  Array.from(xml.matchAll(/<list\s[^>]*>([^]*?)<\/list>/g), ([, body]) => ({
    entries: Array.from(
      body!.matchAll(/<entry\s+kind="(\w+)"\s*>([^]*?)<\/entry>/g),
      ([, kind, entry]) => ({
        name: decodeXml(/<name>([^<]*)<\/name>/.exec(entry!)?.[1] ?? ""),
        directory: kind === "dir",
        revision: Number(/<commit\s+revision="(\d+)"/.exec(entry!)?.[1] ?? 0),
      }),
    ),
  }));

/**
 * Whether a folder of `branches` only groups others, as `branches/team` does. A branch is a copy,
 * so it shares names with trunk.
 */
export function groupsBranches(folder: SvnListedFolder, trunk: SvnListedFolder): boolean {
  if (trunk.entries.length === 0) return false;
  const names = new Set(trunk.entries.map((entry) => entry.name));
  return folder.entries.every((entry) => entry.directory && !names.has(entry.name));
}

/** Paths in `svn diff --summarize --xml`, relative to the compared folder. */
export const parseSvnSummary = (
  xml: string,
  folderUrl: string,
): ReadonlyArray<{ readonly path: string; readonly whole: boolean }> =>
  Array.from(xml.matchAll(/<path(\s[^>]*)>([^<]*)<\/path>/g), ([, attributes, url]) => ({
    path: decode(decodeXml(url!)).slice(decode(folderUrl).length + 1),
    // Everything under a folder that comes or goes is touched, which svn can list as one path.
    whole: !/\bitem="(?:modified|none)"/.test(attributes!),
  })).filter((change) => change.path !== "");

const decode = (encoded: string) => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
};

/** The local changes a switch would have to merge, for which Git refuses to check out a branch. */
export function changesInTheWay(
  entries: ReadonlyArray<SvnStatusEntry>,
  incoming: ReturnType<typeof parseSvnSummary>,
): ReadonlyArray<string> {
  const paths = new Set(incoming.map((change) => change.path));
  const whole = incoming.filter((change) => change.whole).map((change) => `${change.path}/`);
  return entries
    .filter(
      ({ path, status, external }) =>
        external === null &&
        status !== "unchanged" &&
        (paths.has(path) ||
          whole.some((folder) => path.startsWith(folder)) ||
          // A folder listed whole, such as a new or a deleted one.
          (status !== "modified" && incoming.some((change) => change.path.startsWith(`${path}/`)))),
    )
    .map((entry) => entry.path);
}

/** The newest revision in the working copy, from `svnversion`. */
export const newestRevision = (output: string): number | null => {
  const [, first, last] = /^(\d+)(?::(\d+))?[MSP]*\s*$/.exec(output) ?? [];
  return first === undefined ? null : Number(last ?? first);
};
