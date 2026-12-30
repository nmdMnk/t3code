import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkingCopyEntry,
  WorkingCopyLineCounts,
  WorkingCopyStatus,
} from "@t3tools/contracts/workingCopy";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { projectFileWriteRevision } from "./projectCommands.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";

// Editors and SVN clients change the folder without telling the server.
const REFRESH_INTERVAL_MS = 15_000;

export function createWorkingCopyEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const shared = {
    scheduler: vcsCommandScheduler,
    concurrency: vcsCommandConcurrency,
    // A failed action can still have changed files, such as those it added before committing.
    onSettled: (
      target: { readonly environmentId: EnvironmentId; readonly input: { readonly cwd: string } },
      registry: AtomRegistry.AtomRegistry,
    ) =>
      Effect.sync(() =>
        registry.update(
          projectFileWriteRevision(target.environmentId, target.input.cwd),
          (count) => count + 1,
        ),
      ),
  };
  return {
    update: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:update",
      tag: WS_METHODS.workingCopyUpdate,
    }),
    commit: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:commit",
      tag: WS_METHODS.workingCopyCommit,
    }),
    add: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:add",
      tag: WS_METHODS.workingCopyAdd,
    }),
    revert: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:revert",
      tag: WS_METHODS.workingCopyRevert,
    }),
    resolve: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:resolve",
      tag: WS_METHODS.workingCopyResolve,
    }),
    lock: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:lock",
      tag: WS_METHODS.workingCopyLock,
    }),
    unlock: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:unlock",
      tag: WS_METHODS.workingCopyUnlock,
    }),
    setChangelist: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:set-changelist",
      tag: WS_METHODS.workingCopySetChangelist,
    }),
    setStaged: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:set-staged",
      tag: WS_METHODS.workingCopySetStaged,
    }),
    abortMerge: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:abort-merge",
      tag: WS_METHODS.workingCopyAbortMerge,
    }),
    createStash: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:create-stash",
      tag: WS_METHODS.workingCopyCreateStash,
    }),
    stashAction: createEnvironmentRpcCommand(runtime, {
      ...shared,
      label: "environment-data:working-copy:stash-action",
      tag: WS_METHODS.workingCopyStashAction,
    }),
    stashes: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:stashes",
      tag: WS_METHODS.workingCopyGetStashes,
      staleTimeMs: 1_000,
      refreshTrigger: ({ environmentId, input }) =>
        projectFileWriteRevision(environmentId, input.cwd),
    }),
    provider: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:provider",
      tag: WS_METHODS.workingCopyGetProvider,
      staleTimeMs: 60_000,
    }),
    log: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:log",
      tag: WS_METHODS.workingCopyGetLog,
      staleTimeMs: 30_000,
      refreshTrigger: ({ environmentId, input }) =>
        projectFileWriteRevision(environmentId, input.cwd),
    }),
    // What a revision changed never changes again.
    revisionFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:revision-files",
      tag: WS_METHODS.workingCopyGetRevisionFiles,
      staleTimeMs: Number.POSITIVE_INFINITY,
    }),
    revisionDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:revision-diff",
      tag: WS_METHODS.workingCopyGetRevisionDiff,
      staleTimeMs: Number.POSITIVE_INFINITY,
    }),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:status",
      tag: WS_METHODS.workingCopyGetStatus,
      staleTimeMs: 1_000,
      refreshIntervalMs: REFRESH_INTERVAL_MS,
      refreshTrigger: ({ environmentId, input }) =>
        projectFileWriteRevision(environmentId, input.cwd),
    }),
    lineCounts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:line-counts",
      tag: WS_METHODS.workingCopyGetLineCounts,
      staleTimeMs: 1_000,
      refreshIntervalMs: REFRESH_INTERVAL_MS,
      refreshTrigger: ({ environmentId, input }) =>
        projectFileWriteRevision(environmentId, input.cwd),
    }),
    fileDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:working-copy:file-diff",
      tag: WS_METHODS.workingCopyGetFileDiff,
      staleTimeMs: 1_000,
      refreshIntervalMs: REFRESH_INTERVAL_MS,
      refreshTrigger: ({ environmentId, input }) =>
        projectFileWriteRevision(environmentId, input.cwd),
    }),
  };
}

/** SVN writes the repository's root as `^/`, which only its command line needs. */
export const workingCopyLocationLabel = (location: string) => location.replace(/^\^\//, "") || "/";

/** Tells a file's staged change from the one that is not. */
export const workingCopyEntryKey = (entry: WorkingCopyEntry) =>
  entry.staged ? `staged:${entry.path}` : entry.path;

/**
 * A `detail` for `revisionedQuery` around a diff read: SVN folders have no Git status to follow.
 * Every reader of that query passes the same detail, or each would read it from the server again.
 */
export const workingCopyChangesRevision = (
  branch: string | null | undefined,
  lineCounts: WorkingCopyLineCounts | null,
) => (lineCounts === null ? undefined : JSON.stringify([branch, lineCounts]));

export type WorkingCopyGroup = {
  readonly key: string;
  readonly kind:
    | "conflicts"
    | "staged"
    | "changes"
    | "changelist"
    | "external"
    | "locked"
    | "unversioned";
  /** The changelist's name or the external's folder; empty for the others. */
  readonly name: string;
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
};

const GROUP_ORDER = [
  "conflicts",
  "staged",
  "changes",
  "changelist",
  "external",
  "locked",
  "unversioned",
] as const;

const groupOf = (
  entry: WorkingCopyEntry,
  provider: WorkingCopyStatus["provider"],
): Pick<WorkingCopyGroup, "kind" | "name"> => {
  if (entry.status === "conflicted") return { kind: "conflicts", name: "" };
  if (provider === "git") return { kind: entry.staged ? "staged" : "changes", name: "" };
  if (entry.status === "unchanged" && entry.changelist === null) {
    return { kind: "locked", name: "" };
  }
  if (entry.external !== null) return { kind: "external", name: entry.external };
  if (entry.changelist !== null) return { kind: "changelist", name: entry.changelist };
  return { kind: entry.status === "unversioned" ? "unversioned" : "changes", name: "" };
};

/** Conflicts first, then what one commit takes together, then what no commit takes yet. */
export function groupWorkingCopyEntries(
  entries: ReadonlyArray<WorkingCopyEntry>,
  provider: WorkingCopyStatus["provider"],
): ReadonlyArray<WorkingCopyGroup> {
  const groups = new Map<string, WorkingCopyGroup & { readonly entries: WorkingCopyEntry[] }>();
  for (const entry of entries) {
    const { kind, name } = groupOf(entry, provider);
    const key = `${kind}:${name}`;
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { key, kind, name, entries: [entry] });
  }
  const sorted = [...groups.values()].sort(
    (left, right) =>
      GROUP_ORDER.indexOf(left.kind) - GROUP_ORDER.indexOf(right.kind) ||
      left.name.localeCompare(right.name),
  );
  for (const group of sorted) {
    group.entries.sort((left, right) => left.path.localeCompare(right.path));
  }
  return sorted;
}

export type WorkingCopyTreeRow =
  | {
      readonly kind: "folder";
      readonly path: string;
      /** Several names when each folder holds nothing but the next one. */
      readonly name: string;
      readonly depth: number;
      /** The folder's own change, such as its properties. */
      readonly entry: WorkingCopyEntry | null;
      /** Every change in it, its own included. */
      readonly entries: ReadonlyArray<WorkingCopyEntry>;
    }
  | { readonly kind: "entry"; readonly depth: number; readonly entry: WorkingCopyEntry };

/** The rows of a group shown as folders, without what is in the closed ones. */
export function workingCopyTreeRows(
  entries: ReadonlyArray<WorkingCopyEntry>,
  isCollapsed: (folder: string) => boolean,
): ReadonlyArray<WorkingCopyTreeRow> {
  type Node = { entry: WorkingCopyEntry | null; readonly children: Map<string, Node> };
  const root: Node = { entry: null, children: new Map() };
  for (const entry of entries) {
    let node = root;
    for (const name of entry.path.split("/")) {
      let child = node.children.get(name);
      if (child === undefined)
        node.children.set(name, (child = { entry: null, children: new Map() }));
      node = child;
    }
    node.entry = entry;
  }
  const entriesIn = (node: Node): ReadonlyArray<WorkingCopyEntry> => [
    ...(node.entry === null ? [] : [node.entry]),
    ...[...node.children.values()].flatMap(entriesIn),
  ];
  const rows: WorkingCopyTreeRow[] = [];
  const visit = (parent: Node, parentPath: string, depth: number) => {
    const children = [...parent.children].sort(
      ([left, leftNode], [right, rightNode]) =>
        Number(leftNode.children.size === 0) - Number(rightNode.children.size === 0) ||
        left.localeCompare(right),
    );
    for (const [firstName, firstNode] of children) {
      let name = firstName;
      let node = firstNode;
      while (node.entry === null && node.children.size === 1) {
        const [nextName, next] = [...node.children][0]!;
        if (next.children.size === 0) break;
        name = `${name}/${nextName}`;
        node = next;
      }
      const path = `${parentPath}${name}`;
      if (node.children.size === 0) {
        if (node.entry !== null) rows.push({ kind: "entry", depth, entry: node.entry });
        continue;
      }
      rows.push({ kind: "folder", path, name, depth, entry: node.entry, entries: entriesIn(node) });
      if (!isCollapsed(path)) visit(node, `${path}/`, depth + 1);
    }
  };
  visit(root, "", 0);
  return rows;
}

/** Whether a commit can take it. svn refuses the rest until it is sorted out. */
export const isCommittable = (entry: WorkingCopyEntry) =>
  entry.status !== "conflicted" &&
  entry.status !== "unchanged" &&
  entry.status !== "obstructed" &&
  entry.status !== "incomplete";

/**
 * Whether a commit takes it unless told otherwise. As with Git, new files are in. An external is
 * another project, a changelist holds what its owner set apart, and svn refuses the rest.
 */
export const isCommittedByDefault = (entry: WorkingCopyEntry) =>
  entry.external === null && entry.changelist === null && isCommittable(entry);
