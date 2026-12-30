import { decodeXml, parseSvnLogFiles } from "./svnOutput.ts";

/** Each versioned path in `svn status --verbose --xml` and its revision, from the one asked about. */
function readRevisions(xml: string, windowsPaths: boolean): ReadonlyMap<string, number> {
  const revisions = new Map<string, number>();
  let root: string | null = null;
  for (const entry of xml.split("</entry>")) {
    const found = /<entry\s+path="([^"]*)"[^]*?<wc-status[^>]*\srevision="(\d+)"/.exec(entry);
    if (found === null) continue;
    const name = decodeXml(found[1]!);
    const path = windowsPaths ? name.replaceAll("\\", "/") : name;
    root ??= path;
    const inside = path === root ? "" : root === "." ? path : path.slice(root.length + 1);
    // An external that takes a file's place would hide it, so the first one stands.
    if (!revisions.has(inside)) revisions.set(inside, Number(found[2]));
  }
  return revisions;
}

/**
 * Which revisions the working copy lacks. Its own revision does not tell: a commit moves only the
 * files it took, so each path of the newer revisions is compared with the one on disk.
 */
export function incomingRevisions(input: {
  /** `svn log --xml --verbose`, newest first. */
  readonly log: string;
  /** `svn status --verbose --xml` of the same target. */
  readonly status: string;
  /** Where the target lives in its repository, such as `^/trunk`. */
  readonly location: string;
  readonly windowsPaths: boolean;
}): ReadonlyArray<number> {
  const local = readRevisions(input.status, input.windowsPaths);
  const root = input.location.replace(/^\^/, "").replace(/\/$/, "");
  const incoming: number[] = [];
  // Gone since a later revision that the working copy has, so older changes to them are in.
  const deleted: string[] = [];
  const isDeleted = (path: string) =>
    deleted.some((folder) => path === folder || path.startsWith(`${folder}/`));
  for (const entry of input.log.split("</logentry>")) {
    const revision = Number(/<logentry\s+revision="(\d+)"/.exec(entry)?.[1]);
    if (Number.isNaN(revision)) continue;
    const files = parseSvnLogFiles(entry).flatMap((file) =>
      file.path === root
        ? [{ ...file, path: "" }]
        : file.path.startsWith(`${root}/`)
          ? [{ ...file, path: file.path.slice(root.length + 1) }]
          : [],
    );
    const isHere = (file: (typeof files)[number]) => {
      const own = local.get(file.path);
      return own === undefined
        ? file.status === "deleted" || isDeleted(file.path)
        : own >= revision;
    };
    if (files.length === 0 || !files.every(isHere)) {
      incoming.push(revision);
      continue;
    }
    for (const file of files) {
      if (file.status === "deleted" && !local.has(file.path)) deleted.push(file.path);
    }
  }
  return incoming;
}
