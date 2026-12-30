import type { WorkingCopyEntry, WorkingCopyEntryStatus } from "@t3tools/contracts/workingCopy";

import { cn } from "~/lib/utils";
import { statusPresentation } from "./statusPresentation";

export function StatusLetter({
  status,
  isGit = false,
}: {
  readonly status: WorkingCopyEntryStatus;
  readonly isGit?: boolean;
}) {
  const { letter, className } = statusPresentation(status, isGit);
  return (
    <span aria-hidden className={cn("w-3 shrink-0 text-center font-mono font-medium", className)}>
      {letter}
    </span>
  );
}

/** A folder's stand-in for the letters of what it holds. */
export function StatusDot({
  entries,
  isGit,
}: {
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
  readonly isGit: boolean;
}) {
  const statuses = new Set(entries.map((entry) => entry.status));
  const [first] = statuses;
  if (first === undefined) return null;
  const status =
    statuses.size === 1 ? first : statuses.has("conflicted") ? "conflicted" : "modified";
  return (
    <span
      aria-hidden
      className={cn(
        "flex w-3 shrink-0 justify-center",
        statusPresentation(status, isGit).className,
      )}
    >
      <span className="size-1.5 rounded-full bg-current" />
    </span>
  );
}
