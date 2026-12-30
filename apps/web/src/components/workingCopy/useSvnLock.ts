import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkingCopyActionError } from "@t3tools/contracts/workingCopy";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useAtomCommand } from "~/state/use-atom-command";
import { workingCopyEnvironment } from "~/state/workingCopy";

const isActionError = Schema.is(WorkingCopyActionError);

/** Locks a file, asking first when that takes the lock from someone. Null when the user declines. */
export function useSvnLock(environmentId: EnvironmentId, cwd: string) {
  const gt = useGT();
  const run = useAtomCommand(workingCopyEnvironment.lock, { reportFailure: false });
  return async (path: string) => {
    const result = await run({ environmentId, input: { cwd, paths: [path] } });
    if (result._tag !== "Failure") return result;
    const error = squashAtomCommandFailure(result);
    if (!isActionError(error) || error.lockedBy === undefined) return result;
    const confirmed = await requestConfirmDialog(
      [
        gt`${{ path }} is locked by ${{ user: error.lockedBy }}. Take the lock?`,
        gt`They lose it, and cannot commit the file until they lock it again.`,
      ].join("\n"),
      { variant: "destructive" },
    );
    return confirmed ? run({ environmentId, input: { cwd, paths: [path], force: true } }) : null;
  };
}
