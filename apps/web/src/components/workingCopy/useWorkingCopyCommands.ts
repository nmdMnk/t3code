import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "~/state/use-atom-command";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { toastManager } from "../ui/toast";
import { reportWorkingCopyFailure } from "./workingCopyToast";

/** Git commits what is staged, or everything when nothing is, instead of ticked paths. */
export interface GitCommitChoice {
  readonly staged: boolean;
  readonly count: number;
  /** A merge is committed even when it changes nothing. */
  readonly merging: boolean;
}

interface WorkingCopyTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

/** Works as Pull does for Git. */
export function useWorkingCopyUpdate({ environmentId, cwd }: WorkingCopyTarget) {
  const gt = useGT();
  const m = useMessages();
  const [running, setRunning] = useState(false);
  const runUpdate = useAtomCommand(workingCopyEnvironment.update, { reportFailure: false });
  const allowed = useAtomValue(workingCopyEnvironment.update.permissionAtom(environmentId));

  const update = async () => {
    setRunning(true);
    const result = await runUpdate({ environmentId, input: { cwd } });
    setRunning(false);
    if (reportWorkingCopyFailure(result, gt`Update failed`, m)) return;
    const { conflicts, revision, status } = result.value;
    if (conflicts > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Updated to r${{ revision }}`,
        description: gt`Files in conflict: ${{ conflicts }}`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: status === "updated" ? gt`Updated to r${{ revision }}` : gt`Already up to date`,
    });
  };
  return { allowed, running, update };
}

/** Commits the paths with the message, or with a generated one when it is blank. */
export function useWorkingCopyCommit(
  props: WorkingCopyTarget & {
    readonly paths: ReadonlyArray<string>;
    readonly git?: GitCommitChoice | null;
    readonly message: string;
    readonly onCommitted: () => void;
  },
) {
  const { environmentId, cwd, paths, message, git = null } = props;
  const gt = useGT();
  const m = useMessages();
  const [running, setRunning] = useState(false);
  const runCommit = useAtomCommand(workingCopyEnvironment.commit, { reportFailure: false });
  const allowed = useAtomValue(workingCopyEnvironment.commit.permissionAtom(environmentId));

  /** Whether there is a new commit. */
  const commit = async ({ amend = false } = {}): Promise<boolean> => {
    setRunning(true);
    const result = await runCommit({
      environmentId,
      input: {
        cwd,
        paths,
        message,
        ...(git === null ? {} : { staged: git.staged }),
        ...(amend ? { amend } : {}),
      },
    });
    setRunning(false);
    if (reportWorkingCopyFailure(result, amend ? gt`Amend failed` : gt`Commit failed`, m))
      return false;
    if (result.value.status === "skipped_no_changes") {
      toastManager.add({ type: "info", title: gt`Nothing to commit` });
      return false;
    }
    props.onCommitted();
    const revisions = result.value.revisions
      .map((revision) => (git === null ? `r${revision}` : revision))
      .join(", ");
    toastManager.add({
      type: "success",
      title: amend ? gt`Amended as ${{ revisions }}` : gt`Committed ${{ revisions }}`,
      description: result.value.subject,
    });
    return true;
  };
  return {
    allowed,
    running,
    commit,
    canAmend: allowed && !running && git !== null && !git.merging,
    canCommit: allowed && !running && ((git?.count ?? paths.length) > 0 || git?.merging === true),
  };
}
