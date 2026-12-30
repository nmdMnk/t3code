import type {
  WorkingCopyEntry,
  WorkingCopyEntryStatus,
  WorkingCopyRevision,
  WorkingCopyRevisionFile,
  WorkingCopyRevisionRef,
  WorkingCopyStash,
} from "@t3tools/contracts/workingCopy";

export interface GitStatus {
  /** Null before the first commit. */
  readonly head: string | null;
  /** Null when no branch is checked out. */
  readonly branch: string | null;
  readonly upstream: string | null;
  /** Null without an upstream, or when it is gone. */
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
}

const STATUS: Readonly<Record<string, WorkingCopyEntryStatus>> = {
  M: "modified",
  T: "modified",
  A: "added",
  C: "added",
  D: "deleted",
  R: "renamed",
};

/** `path` as seen from the folder `prefix`, both from the root of the repository. */
export function pathFrom(prefix: string, path: string): string {
  const from = prefix.split("/").filter(Boolean);
  const to = path.split("/");
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared += 1;
  return [...from.slice(shared).map(() => ".."), ...to.slice(shared)].join("/");
}

/**
 * Reads `git status --porcelain=v2 --branch -z`. A file with changes both staged and not gives two
 * entries.
 */
export function parseGitStatus(output: string, prefix: string): GitStatus {
  const headers = new Map<string, string>();
  const entries: WorkingCopyEntry[] = [];
  const add = (path: string, fields: Partial<WorkingCopyEntry> & { status: string }) => {
    const isDirectory = path.endsWith("/");
    entries.push({
      kind: isDirectory ? "directory" : "file",
      propertiesModified: false,
      treeConflict: false,
      movedFrom: null,
      movedTo: null,
      changelist: null,
      locked: false,
      external: null,
      staged: false,
      ...fields,
      path: pathFrom(prefix, isDirectory ? path.slice(0, -1) : path),
    } as WorkingCopyEntry);
  };
  const records = output.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const kind = record[0];
    if (kind === "#") {
      const [, name = "", value = ""] = /^# (\S+) (.*)$/.exec(record) ?? [];
      headers.set(name, value);
    } else if (kind === "?") {
      add(record.slice(2), { status: "unversioned" });
    } else if (kind === "u") {
      const path = record.split(" ").slice(10).join(" ");
      // Otherwise only one side has the file, so there are no two versions to choose from.
      add(path, { status: "conflicted", treeConflict: !/^u (?:UU|AA) /.test(record) });
    } else if (kind === "1" || kind === "2") {
      const fields = record.split(" ");
      const path = fields.slice(kind === "1" ? 8 : 9).join(" ");
      const original = kind === "2" ? records[(index += 1)]! : null;
      const isSubmodule = fields[2]?.startsWith("S") ?? false;
      for (const [letter, staged] of [
        [fields[1]![0]!, true],
        [fields[1]![1]!, false],
      ] as const) {
        const status = STATUS[letter];
        if (status === undefined) continue;
        add(path, {
          status,
          staged,
          kind: isSubmodule ? "directory" : "file",
          movedFrom: letter === "R" && original !== null ? pathFrom(prefix, original) : null,
        });
      }
    }
  }
  const oid = headers.get("branch.oid");
  const branch = headers.get("branch.head");
  const counts = /^\+(\d+) -(\d+)$/.exec(headers.get("branch.ab") ?? "");
  return {
    head: oid === undefined || oid === "(initial)" ? null : oid,
    branch: branch === undefined || branch === "(detached)" ? null : branch,
    upstream: headers.get("branch.upstream") ?? null,
    ahead: counts === null ? null : Number(counts[1]),
    behind: counts === null ? null : Number(counts[2]),
    entries,
  };
}

/** One commit of `git log -z` with this format: hash, parents, author, date, refs, message. */
export const GIT_LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%B";

export interface GitLogRefs {
  /** Full names, such as `refs/remotes/origin/main`. */
  readonly upstream: string | null;
  readonly base: string | null;
}

/** Reads the refs that `--decorate=full` prints, leaving out those Git tools keep for themselves. */
function parseRefs(text: string, known: GitLogRefs): ReadonlyArray<WorkingCopyRevisionRef> {
  const refs: WorkingCopyRevisionRef[] = [];
  for (const entry of text.split(", ")) {
    const isHead = entry.startsWith("HEAD -> ");
    const name = entry.replace(/^HEAD -> |^tag: /, "");
    if (entry === "HEAD") refs.push({ name: "HEAD", kind: "current" });
    else if (name.startsWith("refs/heads/")) {
      refs.push({ name: name.slice(11), kind: isHead ? "current" : "branch" });
    } else if (name.startsWith("refs/tags/")) refs.push({ name: name.slice(10), kind: "tag" });
    else if (name.startsWith("refs/remotes/") && !name.endsWith("/HEAD")) {
      refs.push({
        name: name.slice(13),
        kind: name === known.upstream ? "upstream" : name === known.base ? "base" : "remote",
      });
    }
  }
  const order = ["current", "upstream", "base", "branch", "remote", "tag"];
  return refs.sort((left, right) => order.indexOf(left.kind) - order.indexOf(right.kind));
}

export const parseGitLog = (
  output: string,
  known: GitLogRefs,
): ReadonlyArray<WorkingCopyRevision> =>
  output.split("\0").flatMap((record) => {
    const [id = "", parents = "", author = "", date = "", refs = "", ...message] =
      record.split("\x1f");
    return /^[0-9a-f]{40,64}$/.test(id)
      ? [
          {
            id,
            label: id.slice(0, 8),
            parents: parents.split(" ").filter(Boolean),
            author,
            date,
            refs: parseRefs(refs, known),
            message: message.join("\x1f").replaceAll("\r", "").trim(),
          },
        ]
      : [];
  });

/** Reads `--name-status -z`. */
export function parseGitNameStatus(output: string): ReadonlyArray<WorkingCopyRevisionFile> {
  const fields = output.split("\0");
  const files: WorkingCopyRevisionFile[] = [];
  for (let index = 0; index + 1 < fields.length;) {
    const letter = fields[index]!.trim()[0] ?? "";
    const isCopy = letter === "R" || letter === "C";
    const path = fields[index + (isCopy ? 2 : 1)] ?? "";
    const status =
      letter === "R"
        ? "renamed"
        : letter === "A" || letter === "C"
          ? "added"
          : letter === "D"
            ? "deleted"
            : "modified";
    if (path !== "") {
      files.push({ path, kind: "file", status, copiedFrom: isCopy ? fields[index + 1]! : null });
    }
    index += isCopy ? 3 : 2;
  }
  return files;
}

export const GIT_STASH_FORMAT = "%H%x1f%cI%x1f%gs";

/** Reads `git stash list -z`, whose titles are `On main: message` or `WIP on main: 1a2b3c4 subject`. */
export function parseGitStashes(output: string): ReadonlyArray<WorkingCopyStash> {
  return output
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const [id = "", date = "", title = ""] = record.split("\x1f");
      const [, kind, branch = "", message = ""] = /^(WIP on|On) ([^:]+): (.*)$/s.exec(title) ?? [];
      // Without its prefix, a stash nobody named would pass for the commit it was made on.
      return { id, date, branch, message: kind === "On" ? message : title };
    });
}
