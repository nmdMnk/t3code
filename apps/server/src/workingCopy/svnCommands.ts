import type { SvnStatusEntry } from "./svnOutput.ts";

/** svn reads an `@` in a target as the start of a revision unless another one ends the name. */
export const svnTarget = (path: string) => (path.includes("@") ? `${path}@` : path);

/**
 * Splits targets between a `--targets` file and the command line, whose length Windows limits.
 * svn reads the file in the system code page and trims its lines, so only plain names go there.
 */
export function splitSvnTargets(paths: ReadonlyArray<string>): {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
} {
  const plain = (target: string) => /^[!-~](?:[ -~]*[!-~])?$/.test(target);
  const targets = paths.map(svnTarget);
  return {
    file: targets
      .filter(plain)
      .map((target) => `${target}\n`)
      .join(""),
    args: targets.filter((target) => !plain(target)),
  };
}

/** For the commands without `--targets`: Windows takes about 32,000 characters at once. */
export function splitByLength(paths: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> {
  const groups: string[][] = [];
  let length = Number.POSITIVE_INFINITY;
  for (const path of paths) {
    length += path.length + 4;
    if (length > 24_000) {
      groups.push([]);
      length = path.length + 4;
    }
    groups.at(-1)!.push(path);
  }
  return groups;
}

/** The URL of a path, as a revision knew it when one is given. `path` starts at the root. */
export const svnUrlAt = (root: string, path: string, revision?: number | "HEAD") =>
  `${root}${path.split("/").map(encodeURIComponent).join("/")}${revision === undefined ? "" : `@${revision}`}`;

const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/**
 * What to commit for the selected paths, grouped by working copy, the main one last because it may
 * use what the externals hold. svn takes both halves of a move and a new file's new folders, or
 * refuses the commit.
 */
export function planSvnCommit(
  entries: ReadonlyArray<SvnStatusEntry>,
  selected: ReadonlySet<string>,
  /** Folders just added whole, so everything under them is selected too. */
  addedFolders: ReadonlySet<string> = new Set(),
): ReadonlyArray<ReadonlyArray<string>> {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const paths = new Set<string>();
  const include = (path: string) => {
    const entry = byPath.get(path);
    if (
      entry === undefined ||
      entry.status === "unversioned" ||
      entry.status === "unchanged" ||
      paths.has(path)
    )
      return;
    paths.add(path);
    if (entry.movedFrom !== null) include(entry.movedFrom);
    if (entry.movedTo !== null) include(entry.movedTo);
    for (let folder = parentOf(path); folder !== ""; folder = parentOf(folder)) {
      const status = byPath.get(folder)?.status;
      if (status === "added" || status === "replaced") include(folder);
    }
  };
  for (const { path } of entries) {
    let chosen = selected.has(path);
    for (let folder = parentOf(path); !chosen && folder !== ""; folder = parentOf(folder)) {
      chosen = addedFolders.has(folder);
    }
    if (chosen) include(path);
  }
  const groups = new Map<string | null, string[]>();
  for (const path of paths) {
    const external = byPath.get(path)?.external ?? null;
    const group = groups.get(external);
    if (group) group.push(path);
    else groups.set(external, [path]);
  }
  const main = groups.get(null);
  groups.delete(null);
  return [...groups.values(), ...(main ? [main] : [])];
}

const ALREADY_LOCKED = /Path '([^']+)' is already locked by user '([^']+)'/;

export const svnLockHolder = (stderr: string): string | null =>
  ALREADY_LOCKED.exec(stderr)?.[2] ?? null;

/** A sentence for a failed svn command. Codes are stable while the text follows the system language. */
export function svnFailureDetail(stderr: string): string {
  const has = (...codes: ReadonlyArray<string>) => codes.some((code) => stderr.includes(code));
  if (has("E170001", "E215004")) {
    return "SVN could not sign in. Run svn update in a terminal once and save your credentials, then try again.";
  }
  if (has("E155011", "E160028", "E160024", "E170004")) {
    return "Some of these files changed in the repository. Update, then commit again.";
  }
  const holder = ALREADY_LOCKED.exec(stderr);
  if (holder) {
    return `${holder[1]!.slice(holder[1]!.lastIndexOf("/") + 1)} is already locked by ${holder[2]}.`;
  }
  if (has("160035", "E195022", "E160037", "E160038")) {
    return "Some of these files are locked by someone else, or in another working copy.";
  }
  if (has("E195013")) return "This working copy does not hold the lock.";
  if (has("E155015")) return "Some of these files are in conflict. Resolve them, then try again.";
  if (has("E155004", "E155037")) {
    return "The working copy is locked. Wait for other SVN operations to finish, or run svn cleanup if one was interrupted.";
  }
  if (has("E721113")) {
    return "SVN cannot read a file name with characters outside this computer's system language.";
  }
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.replace(/^svn: (?:warning: )?(?:[EW]\d+: )?/, "").trim())
    .filter((line) => line !== "" && !line.endsWith("(details follow):"));
  return [...new Set(lines)].join("\n").slice(0, 1_000) || "SVN reported an error.";
}
