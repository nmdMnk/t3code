import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import type { VcsListRefsInput, VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import type { WorkingCopyActionError, WorkingCopyError } from "@t3tools/contracts/workingCopy";
import { refSearchMatcher } from "@t3tools/shared/git";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  branchNameError,
  changesInTheWay,
  groupsBranches,
  newestRevision,
  parseSvnList,
  parseSvnSummary,
  splitBranchPath,
  svnLayoutOf,
  type SvnLayout,
} from "./svnBranches.ts";
import { splitByLength, svnUrlAt } from "./svnCommands.ts";
import type { parseSvnInfo, SvnStatusEntry } from "./svnOutput.ts";

const LIST_MAX_AGE_MS = 30_000;
const LIST_MAX_OUTPUT_BYTES = 16_000_000;
/** Past this, telling a folder that groups branches from a branch costs too many requests. */
const MAX_INSPECTED_FOLDERS = 300;
const MAX_GROUP_DEPTH = 3;
const REFS_PAGE = 100;

interface BranchDependencies {
  readonly runSvn: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly targets?: ReadonlyArray<string>;
    readonly stdin?: string;
    readonly maxOutputBytes?: number;
  }) => Effect.Effect<
    { readonly stdout: string; readonly stdoutTruncated: boolean },
    WorkingCopyError
  >;
  readonly readInfo: (
    operation: string,
    cwd: string,
    target?: string,
  ) => Effect.Effect<ReturnType<typeof parseSvnInfo>, WorkingCopyError>;
  readonly readEntries: (
    operation: string,
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<SvnStatusEntry>, WorkingCopyError>;
  readonly actionError: (
    operation: string,
    cwd: string,
    detail: string,
  ) => (cause?: unknown) => WorkingCopyActionError;
}

interface BranchList {
  readonly readAt: number;
  readonly trunk: string | null;
  readonly branches: string;
  /** The branches, with the revision that last changed each. */
  readonly revisions: ReadonlyMap<string, number>;
}

interface Checkout {
  /** The folder that was checked out, which is what a switch moves. */
  readonly path: string;
  readonly root: string;
  readonly layout: SvnLayout;
  readonly name: string;
  readonly isTrunk: boolean;
  /** The checked out folder inside the branch, then the project's folder inside that. */
  readonly inside: string;
  readonly below: string;
}

export const makeWorkingCopyBranches = Effect.fn("WorkingCopyBranches.make")(function* ({
  runSvn,
  readInfo,
  readEntries,
  actionError,
}: BranchDependencies) {
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const lists = new Map<string, BranchList>();
  const listKey = (checkout: Pick<Checkout, "root" | "layout">) =>
    `${checkout.root}${checkout.layout.project}`;

  const readList = Effect.fn("WorkingCopyBranches.readList")(function* (
    operation: string,
    cwd: string,
    checkout: Pick<Checkout, "root" | "layout">,
    maxAgeMs = LIST_MAX_AGE_MS,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = lists.get(listKey(checkout));
    if (cached && now - cached.readAt < maxAgeMs) return cached;
    const { root, layout } = checkout;
    const list = (folders: ReadonlyArray<string>) =>
      Effect.forEach(
        splitByLength(folders.map((folder) => svnUrlAt(root, folder, "HEAD"))),
        (targets) =>
          runSvn({
            operation,
            cwd,
            args: ["list", "--xml"],
            targets,
            maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
          }),
      ).pipe(Effect.map((outputs) => outputs.flatMap((output) => parseSvnList(output.stdout))));

    const names = (yield* list([layout.project]))[0]?.entries ?? [];
    const trunk = names.find((entry) => /^trunk$/i.test(entry.name))?.name ?? null;
    const branches = names.find((entry) => /^branches$/i.test(entry.name))?.name;
    const revisions = new Map<string, number>();
    if (branches !== undefined) {
      const folder = `${layout.project}/${branches}`;
      const [top, trunkFolder] = yield* list([
        folder,
        ...(trunk === null ? [] : [`${layout.project}/${trunk}`]),
      ]);
      let found = (top?.entries ?? []).filter((entry) => entry.directory);
      for (let depth = 1; found.length > 0; depth += 1) {
        // A branch stays one, so only folders not seen before are looked into.
        const unknown = found.filter((entry) => !cached?.revisions.has(entry.name));
        const inspected =
          trunkFolder === undefined ||
          depth > MAX_GROUP_DEPTH ||
          unknown.length > MAX_INSPECTED_FOLDERS
            ? []
            : unknown;
        const contents = yield* list(inspected.map((entry) => `${folder}/${entry.name}`));
        const groups = new Map(
          inspected.flatMap((entry, index) =>
            groupsBranches(contents[index]!, trunkFolder!)
              ? [[entry.name, contents[index]!] as const]
              : [],
          ),
        );
        for (const entry of found) {
          if (!groups.has(entry.name)) revisions.set(entry.name, entry.revision);
        }
        found = Array.from(groups).flatMap(([name, group]) =>
          group.entries.map((entry) => ({ ...entry, name: `${name}/${entry.name}` })),
        );
      }
    }
    const result = { readAt: now, trunk, branches: branches ?? "branches", revisions };
    lists.set(listKey(checkout), result);
    return result;
  });

  /** Null when the folder is on no branch that the repository's layout tells. */
  const readCheckout = Effect.fn("WorkingCopyBranches.readCheckout")(function* (
    operation: string,
    cwd: string,
  ) {
    const info = yield* readInfo(operation, cwd);
    if (info.checkout === "" || info.root === "") return null;
    const checkoutPath = path.resolve(info.checkout);
    const below = path.relative(checkoutPath, cwd).split(path.sep).filter(Boolean);
    const location = info.location.replace(/^\^/, "").split("/").filter(Boolean);
    const layout = svnLayoutOf(location.slice(0, location.length - below.length).join("/"));
    if (layout === null) return null;
    const { root } = info;
    let known: ReadonlySet<string> = new Set(
      lists.get(listKey({ root, layout }))?.revisions.keys(),
    );
    if (layout.kind === "branches" && layout.rest.length > 1) {
      const isKnown = layout.rest.some((_, index) =>
        known.has(layout.rest.slice(0, index + 1).join("/")),
      );
      // Only the repository tells `team/feature` from a folder of the branch `team`.
      if (!isKnown) {
        known = yield* readList(operation, cwd, { root, layout }).pipe(
          Effect.map((list) => new Set(list.revisions.keys())),
          Effect.orElseSucceed(() => known),
        );
      }
    }
    const { name, inside } = splitBranchPath(layout, known);
    return {
      path: checkoutPath,
      root,
      layout,
      name,
      isTrunk: layout.kind === "trunk",
      inside,
      below: location
        .slice(location.length - below.length)
        .map((segment) => `/${segment}`)
        .join(""),
    } satisfies Checkout;
  });

  const requireCheckout = Effect.fn("WorkingCopyBranches.requireCheckout")(function* (
    operation: string,
    cwd: string,
  ) {
    const checkout = yield* readCheckout(operation, cwd);
    if (checkout !== null) return checkout;
    return yield* actionError(
      operation,
      cwd,
      "This SVN folder is not in a trunk or branches folder, so its branches are unknown.",
    )();
  });

  /** From the repository's root. */
  const folderOf = ({ layout }: Checkout, list: BranchList, name: string) =>
    name === (layout.kind === "trunk" ? layout.folder : list.trunk)
      ? `${layout.project}/${name}`
      : `${layout.project}/${list.branches}/${name}`;

  const currentBranch = Effect.fn("WorkingCopyBranches.currentBranch")(function* (cwd: string) {
    const checkout = yield* readCheckout("WorkingCopyBranches.currentBranch", cwd);
    return checkout === null ? null : { name: checkout.name, isDefault: checkout.isTrunk };
  });

  const listRefs = Effect.fn("WorkingCopyBranches.listRefs")(function* (
    cwd: string,
    input: VcsListRefsInput,
  ) {
    const operation = "WorkingCopyBranches.listRefs";
    const checkout = yield* readCheckout(operation, cwd);
    const list =
      checkout === null || input.refKind === "remote"
        ? null
        : yield* readList(operation, cwd, checkout, input.refresh ? 0 : LIST_MAX_AGE_MS);
    const refs: VcsRef[] = [];
    if (checkout !== null && list !== null) {
      const add = (name: string, isDefault = false) =>
        refs.push({
          name,
          current: name === checkout.name,
          isRemote: false,
          isDefault,
          worktreePath: null,
        });
      const trunk = checkout.isTrunk ? checkout.name : list.trunk;
      // In the order Git's branches come: this one, the default, then the last changed.
      if (!checkout.isTrunk) add(checkout.name);
      if (trunk !== null) add(trunk, true);
      for (const [name] of [...list.revisions].sort(([, left], [, right]) => right - left)) {
        if (name !== checkout.name && name !== trunk) add(name);
      }
    }
    const matches = input.query ? refSearchMatcher(input.query) : () => true;
    const found = refs.filter((ref) => matches(ref.name));
    const start = input.cursor ?? 0;
    const end = start + (input.limit ?? REFS_PAGE);
    return {
      refs: found.slice(start, end),
      // It is no Git repository, which is what every reader of this asks.
      isRepo: false,
      hasPrimaryRemote: false,
      nextCursor: end < found.length ? end : null,
      totalCount: found.length,
    } satisfies VcsListRefsResult;
  });

  const newest = (operation: string, cwd: string) =>
    vcsProcess
      .run({ operation, command: "svnversion", args: ["--no-newline"], cwd, timeoutMs: 180_000 })
      .pipe(
        Effect.map((output) => newestRevision(output.stdout)),
        // Some SVN installations lack the tool.
        Effect.orElseSucceed(() => null),
      );

  const moveCheckout = (operation: string, checkout: Checkout, folder: string) =>
    runSvn({
      operation,
      cwd: checkout.path,
      args: ["switch", "--accept", "postpone"],
      targets: [svnUrlAt(checkout.root, `${folder}${checkout.inside}`, "HEAD"), "."],
    });

  const switchTo = Effect.fn("WorkingCopyBranches.switchTo")(function* (cwd: string, name: string) {
    const operation = "WorkingCopyBranches.switchTo";
    const checkout = yield* requireCheckout(operation, cwd);
    if (checkout.name === name) return name;
    const invalid = branchNameError(name);
    if (invalid !== null) return yield* actionError(operation, cwd, invalid)();
    const folder = folderOf(checkout, yield* readList(operation, cwd, checkout), name);
    const entries = (yield* readEntries(operation, checkout.path)).filter(
      (entry) => entry.status !== "unchanged",
    );
    const conflicted = entries.find((entry) => entry.status === "conflicted");
    if (conflicted) {
      const detail = `${conflicted.path} is in conflict. Resolve it, then switch.`;
      return yield* actionError(operation, cwd, detail)();
    }
    if (entries.length > 0) {
      // svn would merge these and leave conflicts behind. Git refuses such a checkout.
      const { location } = yield* readInfo(operation, checkout.path);
      const from = svnUrlAt(checkout.root, location.replace(/^\^/, ""));
      const revision = (yield* newest(operation, checkout.path)) ?? "HEAD";
      const summary = yield* runSvn({
        operation,
        cwd: checkout.path,
        args: [
          "diff",
          "--summarize",
          "--xml",
          `--old=${from}@${revision}`,
          `--new=${svnUrlAt(checkout.root, `${folder}${checkout.inside}`, "HEAD")}`,
        ],
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      });
      const blocked = changesInTheWay(entries, parseSvnSummary(summary.stdout, from));
      if (blocked.length > 0) {
        const more = blocked.length > 5 ? ` and ${blocked.length - 5} more` : "";
        return yield* actionError(
          operation,
          cwd,
          `Your local changes to these files would clash with ${name}: ${blocked.slice(0, 5).join(", ")}${more}. Commit or revert them, then switch.`,
        )();
      }
    }
    yield* moveCheckout(operation, checkout, folder);
    return name;
  });

  /** Commits the copy to the repository: an SVN branch exists only there. */
  const create = Effect.fn("WorkingCopyBranches.create")(function* (
    cwd: string,
    name: string,
    andSwitch: boolean,
  ) {
    const operation = "WorkingCopyBranches.create";
    const checkout = yield* requireCheckout(operation, cwd);
    const invalid = branchNameError(name);
    if (invalid !== null) return yield* actionError(operation, cwd, invalid)();
    const list = yield* readList(operation, cwd, checkout, 0);
    const { layout, root } = checkout;
    const target = `${layout.project}/${list.branches}/${name}`;
    const taken = [...list.revisions.keys()].find(
      (branch) => branch === name || name.startsWith(`${branch}/`),
    );
    // svn would put the copy inside a folder that exists.
    const exists =
      name === list.trunk ||
      taken !== undefined ||
      (yield* readInfo(operation, cwd, svnUrlAt(root, target, "HEAD")).pipe(
        Effect.map((info) => info.location !== ""),
        Effect.orElseSucceed(() => false),
      ));
    if (exists) {
      return yield* actionError(
        operation,
        cwd,
        `A branch named ${taken ?? name} already exists.`,
      )();
    }
    const source =
      layout.kind === "tags"
        ? `${layout.project}/${checkout.name}`
        : folderOf(checkout, list, checkout.name);
    // What the working copy has, not what others committed since.
    const revision = (yield* newest(operation, checkout.path)) ?? "HEAD";
    yield* runSvn({
      operation,
      cwd,
      args: ["copy", "--parents", "--encoding", "UTF-8", "--file", "-"],
      targets: [svnUrlAt(root, source, revision), svnUrlAt(root, target)],
      stdin: `Create branch ${name} from ${checkout.name}`,
    });
    lists.set(listKey(checkout), {
      ...list,
      readAt: 0,
      revisions: new Map(list.revisions).set(name, Number.MAX_SAFE_INTEGER),
    });
    if (andSwitch) yield* moveCheckout(operation, checkout, target);
    return name;
  });

  /**
   * What a branch is compared with, as Git's merge base: the other branch up to the first change
   * this one does not have. Null on trunk, which is compared with nothing.
   */
  const comparisonBase = Effect.fn("WorkingCopyBranches.comparisonBase")(function* (
    operation: string,
    cwd: string,
    requested?: string,
  ) {
    const checkout = yield* readCheckout(operation, cwd);
    if (checkout === null || checkout.isTrunk) return null;
    const list = yield* readList(operation, cwd, checkout, Number.POSITIVE_INFINITY);
    const name = requested ?? list.trunk;
    if (name === null || name === checkout.name) return null;
    const invalid = branchNameError(name);
    if (invalid !== null) return yield* actionError(operation, cwd, invalid)();
    const folder = `${folderOf(checkout, list, name)}${checkout.inside}${checkout.below}`;
    const [eligible, info] = yield* Effect.all(
      [
        runSvn({
          operation,
          cwd,
          args: ["mergeinfo", "--show-revs", "eligible"],
          targets: [svnUrlAt(checkout.root, folder, "HEAD"), "."],
          maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
        }),
        readInfo(operation, cwd, svnUrlAt(checkout.root, folder, "HEAD")),
      ],
      { concurrency: 2 },
    );
    const first = /^r(\d+)/m.exec(eligible.stdout)?.[1];
    return {
      name,
      head: checkout.name,
      root: checkout.root,
      folder,
      revision: first === undefined ? Number(info.revision) : Number(first) - 1,
    };
  });

  return { currentBranch, listRefs, switchTo, create, comparisonBase, newest };
});
