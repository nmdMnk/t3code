import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import type { MessageResolver } from "~/i18n/messages";
import { toBranchActionErrorMessage } from "../BranchToolbar.logic";
import { resolveGitActionResultToastTiming } from "../GitActionsControl.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Shows why an action failed, as Git actions do, and tells whether it failed. */
export function reportWorkingCopyFailure<A, E>(
  result: AtomCommandResult<A, E>,
  title: string,
  messages: MessageResolver,
): result is Extract<AtomCommandResult<A, E>, { _tag: "Failure" }> {
  if (result._tag !== "Failure") return false;
  if (!isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: toBranchActionErrorMessage(squashAtomCommandFailure(result), messages),
        timeout: resolveGitActionResultToastTiming("error").timeout,
      }),
    );
  }
  return true;
}
