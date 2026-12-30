import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkingCopyEntry,
  WorkingCopyResolution,
  WorkingCopyStatus,
} from "@t3tools/contracts/workingCopy";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useAtomCommand } from "~/state/use-atom-command";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { useSvnLock } from "./useSvnLock";
import { reportWorkingCopyFailure } from "./workingCopyToast";

const QUIET = { reportFailure: false } as const;

export function useWorkingCopyEntryActions(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly provider: WorkingCopyStatus["provider"];
}) {
  const { environmentId, cwd } = props;
  const isGit = props.provider === "git";
  const gt = useGT();
  const m = useMessages();
  const [running, setRunning] = useState(false);
  const runAdd = useAtomCommand(workingCopyEnvironment.add, QUIET);
  const runRevert = useAtomCommand(workingCopyEnvironment.revert, QUIET);
  const runSetStaged = useAtomCommand(workingCopyEnvironment.setStaged, QUIET);
  const runResolve = useAtomCommand(workingCopyEnvironment.resolve, QUIET);
  const runLock = useSvnLock(environmentId, cwd);
  const runUnlock = useAtomCommand(workingCopyEnvironment.unlock, QUIET);
  const runSetChangelist = useAtomCommand(workingCopyEnvironment.setChangelist, QUIET);
  // Every change to the working copy takes the same permission.
  const allowed = useAtomValue(workingCopyEnvironment.revert.permissionAtom(environmentId));

  const track = async <A, E>(
    action: Promise<AtomCommandResult<A, E> | null>,
    failureTitle: string,
  ) => {
    setRunning(true);
    const result = await action;
    if (result !== null) reportWorkingCopyFailure(result, failureTitle, m);
    setRunning(false);
  };
  const target = (...entries: ReadonlyArray<WorkingCopyEntry>) => ({
    cwd,
    paths: entries.map((entry) => entry.path),
  });

  return {
    isGit,
    canChange: allowed && !running,
    add: (entries: ReadonlyArray<WorkingCopyEntry>) =>
      track(runAdd({ environmentId, input: target(...entries) }), gt`Add failed`),
    setStaged: (entries: ReadonlyArray<WorkingCopyEntry>, staged: boolean) =>
      track(
        runSetStaged({ environmentId, input: { ...target(...entries), staged } }),
        staged ? gt`Stage failed` : gt`Unstage failed`,
      ),
    /** Git's changes since the last staging; new files are deleted. */
    discard: async (entries: ReadonlyArray<WorkingCopyEntry>) => {
      const [first] = entries;
      if (first === undefined) return;
      const created = entries.filter((entry) => entry.status === "unversioned").length;
      const confirmed = await requestConfirmDialog(
        [
          entries.length > 1
            ? gt`Discard all ${{ count: entries.length }} changes?`
            : created === 1
              ? gt`Delete ${{ path: first.path }}?`
              : gt`Discard changes in ${{ path: first.path }}?`,
          created === 0
            ? gt`They are lost for good.`
            : entries.length === 1
              ? gt`Git does not have this file, so it is lost for good.`
              : gt`They are lost for good. Untracked files to delete: ${{ count: created }}.`,
        ].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
      await track(runRevert({ environmentId, input: target(...entries) }), gt`Discard failed`);
    },
    revert: async (entries: ReadonlyArray<WorkingCopyEntry>) => {
      const [first] = entries;
      if (first === undefined) return;
      const wholeFolder = entries.some(
        (entry) =>
          entry.kind === "directory" &&
          entry.status !== "modified" &&
          entry.status !== "conflicted",
      );
      const single = entries.length === 1;
      const confirmed = await requestConfirmDialog(
        [
          single
            ? gt`Revert ${{ path: first.path }}?`
            : gt`Revert all ${{ count: entries.length }} changes?`,
          single
            ? wholeFolder
              ? gt`Local changes to this folder and everything in it are lost.`
              : gt`Its local changes are lost.`
            : gt`These local changes are lost.`,
        ].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
      await track(runRevert({ environmentId, input: target(...entries) }), gt`Revert failed`);
    },
    resolve: async (entry: WorkingCopyEntry, resolution: WorkingCopyResolution) => {
      const { path } = entry;
      if (resolution === "theirs") {
        const confirmed = await requestConfirmDialog(
          [
            isGit
              ? gt`Accept the incoming version of ${{ path }}?`
              : gt`Use the repository's version of ${{ path }}?`,
            gt`Its local changes are lost.`,
          ].join("\n"),
          { variant: "destructive" },
        );
        if (!confirmed) return;
      }
      await track(
        runResolve({ environmentId, input: { ...target(entry), resolution } }),
        gt`Could not resolve the conflict`,
      );
    },
    lock: (entry: WorkingCopyEntry) => track(runLock(entry.path), gt`Lock failed`),
    unlock: (entry: WorkingCopyEntry) =>
      track(runUnlock({ environmentId, input: target(entry) }), gt`Unlock failed`),
    setChangelist: (entries: ReadonlyArray<WorkingCopyEntry>, changelist: string | null) =>
      track(
        runSetChangelist({ environmentId, input: { ...target(...entries), changelist } }),
        gt`Could not change the changelist`,
      ),
  };
}

export type WorkingCopyEntryActions = ReturnType<typeof useWorkingCopyEntryActions>;
