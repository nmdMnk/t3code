import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useGitStackedAction, useVcsPullAction } from "~/state/sourceControlActions";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { toastManager } from "../ui/toast";
import { reportWorkingCopyFailure } from "./workingCopyToast";

/**
 * Fetch, pull and push of the Source control panel. They run T3 Code's own Git actions, whose pull
 * only fast-forwards, so one that needs a merge goes through the panel's own service.
 */
export function useGitRemoteActions(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** Reads again what the panel shows. */
  readonly onDone: () => void;
}) {
  const { environmentId, cwd, onDone } = props;
  const gt = useGT();
  const m = useMessages();
  const [running, setRunning] = useState<"fetch" | "pull" | "push" | null>(null);
  const status = useEnvironmentQuery(vcsEnvironment.status({ environmentId, input: { cwd } }));
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const mergePull = useAtomCommand(workingCopyEnvironment.update, { reportFailure: false });
  const runAbortMerge = useAtomCommand(workingCopyEnvironment.abortMerge, { reportFailure: false });
  const pullAction = useVcsPullAction({ environmentId, cwd });
  const stackedAction = useGitStackedAction({ environmentId, cwd });

  const track = async (kind: "fetch" | "pull" | "push", action: () => Promise<void>) => {
    setRunning(kind);
    await action();
    setRunning(null);
    onDone();
  };

  const { aheadCount = 0, behindCount = 0 } = status.data ?? {};
  const refuse = (title: string, description: string) =>
    toastManager.add({ type: "error", title, description });

  return {
    running,
    isAllowed: pullAction.isAllowed,
    hasRemote: status.data?.hasPrimaryRemote ?? false,
    fetch: () =>
      track("fetch", async () => {
        const result = await refreshStatus({ environmentId, input: { cwd } });
        reportWorkingCopyFailure(result, gt`Fetch failed`, m);
      }),
    pull: async () => {
      await track("pull", async () => {
        if (aheadCount > 0) {
          const merged = await mergePull({ environmentId, input: { cwd } });
          if (reportWorkingCopyFailure(merged, gt`Pull failed`, m)) return;
          const { status: outcome, conflicts } = merged.value;
          toastManager.add(
            conflicts > 0
              ? {
                  type: "warning",
                  title: gt`Pulled with conflicts`,
                  description: gt`Resolve them under Merge changes, then commit.`,
                }
              : {
                  type: "success",
                  title: outcome === "updated" ? gt`Pulled` : gt`Already up to date`,
                },
          );
          return;
        }
        const result = await pullAction.run();
        if (reportWorkingCopyFailure(result, gt`Pull failed`, m)) return;
        toastManager.add({
          type: "success",
          title: result.value.status === "pulled" ? gt`Pulled` : gt`Already up to date`,
        });
      });
    },
    abortMerge: async () => {
      const confirmed = await requestConfirmDialog(
        [
          gt`Abort the merge?`,
          gt`Your files go back to how they were before it. What you resolved is lost.`,
        ].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
      const result = await runAbortMerge({ environmentId, input: { cwd } });
      reportWorkingCopyFailure(result, gt`Could not abort the merge`, m);
      onDone();
    },
    push: async () => {
      if (behindCount > 0) {
        refuse(gt`Push failed`, gt`Branch is behind upstream. Pull/rebase before pushing.`);
        return;
      }
      const branch = status.data?.refName ?? null;
      if (status.data?.isDefaultRef) {
        const confirmed = await requestConfirmDialog(
          [
            gt`Push to the default branch?`,
            gt`Your commits go straight to ${{ branch: branch ?? "" }}.`,
          ].join("\n"),
        );
        if (!confirmed) return;
      }
      await track("push", async () => {
        const result = await stackedAction.run({
          actionId: randomUUID(),
          action: "push",
          ...(branch === null ? {} : { expectedBranch: branch }),
        });
        if (reportWorkingCopyFailure(result, gt`Push failed`, m)) return;
        const { title, description } = result.value.toast;
        toastManager.add({ type: "success", title, ...(description ? { description } : {}) });
      });
    },
  };
}

export type GitRemoteActions = ReturnType<typeof useGitRemoteActions>;
