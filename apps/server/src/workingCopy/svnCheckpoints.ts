import { structuredPatch } from "diff";
import * as Schema from "effect/Schema";

import {
  contentlessPatch,
  decodeXml,
  patchFileNames,
  parseSvnLogFiles,
  patchHeader,
  type SvnFileChange,
} from "./svnOutput.ts";

/**
 * What a file held: nothing, `text:` and the hash its text is stored under, or `opaque:` and what
 * tells one version from another, for a file that is binary or too large to compare.
 */
const CheckpointContent = Schema.NullOr(Schema.String);
export type CheckpointContent = typeof CheckpointContent.Type;

const CheckpointFile = Schema.Struct({
  content: CheckpointContent,
  /** Before the change that first listed it, which is what earlier checkpoints had. */
  base: CheckpointContent,
  /** Nothing uncommitted. Listed only because an earlier checkpoint is compared with it. */
  clean: Schema.Boolean,
  /** How often this folder committed it, which tells the turn's own work from an update's. */
  commits: Schema.Number,
  /** Size and time on disk, so an unchanged file is not read again. */
  stamp: Schema.String,
});
export type CheckpointFile = typeof CheckpointFile.Type;

/** The files that differ from the repository, and those that did in the checkpoint before. */
export const SvnCheckpoint = Schema.Struct({
  capturedAt: Schema.Number,
  /** The newest revision any file came from. */
  newest: Schema.Number,
  files: Schema.Record(Schema.String, CheckpointFile),
});
export type SvnCheckpoint = typeof SvnCheckpoint.Type;

export interface VerboseStatus {
  /** The listing without its unchanged files, which is what a plain status prints. */
  readonly changed: string;
  readonly newest: number;
  /** Files at the revision that last changed them though the folder is older: committed from here. */
  readonly committed: ReadonlyArray<{ readonly path: string; readonly revision: number }>;
  /** Folders that come from elsewhere, whose commits are their own. */
  readonly externals: ReadonlyArray<string>;
}

/** Reads `svn status --verbose --xml`, which on a game project lists tens of thousands of files. */
export function readVerboseStatus(xml: string, windowsPaths: boolean): VerboseStatus {
  const changed: string[] = [];
  const externals: string[] = [];
  const candidates: { path: string; revision: number }[] = [];
  let folderRevision: number | null = null;
  let newest = 0;
  const pathOf = (entry: string) => {
    const name = decodeXml(/<entry\s+path="([^"]*)"/.exec(entry)?.[1] ?? "");
    return windowsPaths ? name.replaceAll("\\", "/") : name;
  };
  for (const entry of xml.split("</entry>")) {
    if (entry.includes('item="external"')) externals.push(pathOf(entry));
    if (
      !entry.includes('item="normal"') ||
      /props="(?:modified|conflicted)"|<\/?changelist/.test(entry)
    ) {
      changed.push(entry);
    }
    const commit = /<commit\s+revision="(\d+)"/.exec(entry);
    if (commit === null) continue;
    const committedIn = Number(commit[1]);
    const revision = Number(/<wc-status[^>]*\srevision="(\d+)"/.exec(entry)?.[1]);
    folderRevision ??= revision;
    newest = Math.max(newest, committedIn);
    if (committedIn > folderRevision && committedIn === revision) {
      candidates.push({ path: pathOf(entry), revision });
    }
  }
  return {
    changed: changed.join("</entry>"),
    newest,
    externals,
    committed: candidates.filter(
      ({ path }) => !externals.some((folder) => path === folder || path.startsWith(`${folder}/`)),
    ),
  };
}

// svn prints this in the system's language: English, Italian, Spanish and Portuguese put the number
// last, German and French first.
const COMMITTED =
  /^(?:Commit[^\d\n]*?(\d+)\b|Revision (\d+) übertragen|Révision (\d+) propagée)/gimu;

/** The revisions that the turn's commands say they created. */
export const committedRevisions = (outputs: ReadonlyArray<string>): ReadonlySet<number> =>
  new Set(
    outputs.flatMap((output) =>
      Array.from(output.matchAll(COMMITTED), ([, last, german, french]) =>
        Number(last ?? german ?? french),
      ),
    ),
  );

export interface SvnRoot {
  /** Relative to the working copy, which is `.` itself. */
  readonly folder: string;
  readonly repository: string;
  /** Where the folder lives in the repository, such as `/trunk`. */
  readonly location: string;
}

/** Reads `svn info --xml` of the working copy and its externals. */
export const parseSvnRoots = (xml: string, windowsPaths: boolean): ReadonlyArray<SvnRoot> =>
  xml.split("</entry>").flatMap((entry) => {
    const folder = decodeXml(/<entry[^>]*?\spath="([^"]*)"/.exec(entry)?.[1] ?? "");
    const location = /<relative-url>\^([^<]*)<\/relative-url>/.exec(entry)?.[1];
    if (location === undefined || !/<entry[^>]*\skind="dir"/.test(entry)) return [];
    return [
      {
        folder: windowsPaths ? folder.replaceAll("\\", "/") : folder,
        repository: /<root>([^<]*)<\/root>/.exec(entry)?.[1] ?? "",
        location: decodeURIComponent(decodeXml(location)).replace(/\/$/, ""),
      },
    ];
  });

/**
 * What a commit changed in these folders of one repository, from `svn log --xml --verbose`, with
 * the name each file has here. None if the commit is older than the turn.
 */
export function committedFiles(xml: string, roots: ReadonlyArray<SvnRoot>, sinceSeconds: number) {
  const date = Date.parse(/<date>([^<]*)<\/date>/.exec(xml)?.[1] ?? "") / 1000;
  // Another repository can have the same number. The day allows for clocks that disagree.
  if (Number.isNaN(date) || date < sinceSeconds - 86_400) return [];
  const nearest = roots.toSorted((left, right) => right.location.length - left.location.length);
  return parseSvnLogFiles(xml).flatMap((file) => {
    const root = nearest.find(({ location }) => file.path.startsWith(`${location}/`));
    if (root === undefined) return [];
    const inside = file.path.slice(root.location.length + 1);
    return [{ ...file, name: root.folder === "." ? inside : `${root.folder}/${inside}` }];
  });
}

export const parseSvnListedFiles = (xml: string): ReadonlyArray<string> =>
  Array.from(xml.matchAll(/<entry\s+kind="file"[^>]*>\s*<name>([^<]*)<\/name>/g), ([, name]) =>
    decodeXml(name!),
  );

export interface CheckpointChange {
  readonly path: string;
  readonly from: CheckpointContent;
  readonly to: CheckpointContent;
}

/** What changed between two checkpoints, leaving out what an update brought in. */
export function checkpointChanges(
  from: SvnCheckpoint,
  to: SvnCheckpoint,
): ReadonlyArray<CheckpointChange> {
  return Object.entries(to.files)
    .flatMap(([path, after]) => {
      const before = from.files[path];
      if (after.clean && (before?.clean ?? true) && after.commits === (before?.commits ?? 0)) {
        return [];
      }
      const change = { path, from: before ? before.content : after.base, to: after.content };
      return change.from === change.to ? [] : [change];
    })
    .sort((left, right) => (left.path < right.path ? -1 : 1));
}

// A larger edit is shown as the old text going and the new one coming, instead of blocking the server.
const COMPARE_TIMEOUT_MS = 500;

const withoutSpaces = (line: string) => line.replace(/\s+/g, "");

export interface CheckpointPatch {
  readonly patch: string;
  readonly additions: number;
  readonly deletions: number;
}

/** A Git-style patch; null when the texts differ only in what is not shown, such as line endings. */
export function checkpointPatch(
  path: string,
  from: string | null,
  to: string | null,
  ignoreWhitespace: boolean,
): CheckpointPatch | null {
  const change: SvnFileChange = from === null ? "new" : to === null ? "deleted" : "change";
  const before = (from ?? "").replaceAll("\r\n", "\n");
  const after = (to ?? "").replaceAll("\r\n", "\n");
  const compared = structuredPatch(path, path, before, after, undefined, undefined, {
    context: 3,
    timeout: COMPARE_TIMEOUT_MS,
    ...(ignoreWhitespace
      ? {
          comparator: (left: string, right: string) =>
            left === right || withoutSpaces(left) === withoutSpaces(right),
        }
      : {}),
  })?.hunks;
  const hunks = compared ?? [replacedWhole(before, after)];
  if (hunks.length === 0 && change === "change") return null;
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const range = (start: number, count: number) => `${count === 0 ? start - 1 : start},${count}`;
  return {
    patch:
      hunks.length === 0
        ? contentlessPatch(path, change, null, false)
        : patchHeader(path, change) +
          patchFileNames(path, change) +
          hunks
            .flatMap((hunk) => [
              `@@ -${range(hunk.oldStart, hunk.oldLines)} +${range(hunk.newStart, hunk.newLines)} @@`,
              ...hunk.lines,
            ])
            .map((line) => `${line}\n`)
            .join(""),
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
  };
}

function replacedWhole(before: string, after: string) {
  const removed = structuredPatch("", "", before, "").hunks;
  const added = structuredPatch("", "", "", after).hunks;
  return {
    oldStart: 1,
    oldLines: removed[0]?.oldLines ?? 0,
    newStart: 1,
    newLines: added[0]?.newLines ?? 0,
    lines: [...removed, ...added].flatMap((hunk) => hunk.lines),
  };
}
