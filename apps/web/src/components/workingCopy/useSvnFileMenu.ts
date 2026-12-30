import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { useGT, useMessages } from "gt-react";

import { useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { toastManager } from "../ui/toast";
import { useSvnLock } from "./useSvnLock";
import { reportWorkingCopyFailure } from "./workingCopyToast";

/**
 * Lock and unlock for the file tree, where files nobody changed yet can be found. Its items are
 * empty outside SVN.
 */
export function useSvnFileMenu(environmentId: EnvironmentId, cwd: string) {
  const gt = useGT();
  const m = useMessages();
  const provider = useEnvironmentQueryData(
    workingCopyEnvironment.provider({ environmentId, input: { cwd } }),
  );
  const allowed = useAtomValue(workingCopyEnvironment.lock.permissionAtom(environmentId));
  const runLock = useSvnLock(environmentId, cwd);
  const runUnlock = useAtomCommand(workingCopyEnvironment.unlock, { reportFailure: false });

  const items: ReadonlyArray<ContextMenuItem> =
    provider?.provider === "svn"
      ? [
          { id: "svn-lock", label: gt`Lock in SVN`, disabled: !allowed },
          { id: "svn-unlock", label: gt`Unlock in SVN`, disabled: !allowed },
        ]
      : [];

  /** False when the clicked item is not one of these. */
  const activate = async (id: string, path: string): Promise<boolean> => {
    if (id !== "svn-lock" && id !== "svn-unlock") return false;
    const locking = id === "svn-lock";
    const result = await (locking
      ? runLock(path)
      : runUnlock({ environmentId, input: { cwd, paths: [path] } }));
    if (result === null) return true;
    if (!reportWorkingCopyFailure(result, locking ? gt`Lock failed` : gt`Unlock failed`, m)) {
      toastManager.add({
        type: "success",
        title: locking ? gt`Locked ${{ path }}` : gt`Unlocked ${{ path }}`,
      });
    }
    return true;
  };
  return { items, activate };
}
