import type { WorkingCopyEntryStatus } from "@t3tools/contracts/workingCopy";
import { msg } from "gt-react";

// The letters `svn status` prints, which its users already read at a glance.
export const STATUS_PRESENTATION: Record<
  WorkingCopyEntryStatus,
  { readonly letter: string; readonly label: string; readonly className: string }
> = {
  modified: { letter: "M", label: msg("Modified"), className: "text-info-foreground" },
  added: { letter: "A", label: msg("Added"), className: "text-success-foreground" },
  deleted: { letter: "D", label: msg("Deleted"), className: "text-destructive-foreground" },
  replaced: { letter: "R", label: msg("Replaced"), className: "text-info-foreground" },
  renamed: { letter: "R", label: msg("Renamed"), className: "text-info-foreground" },
  missing: { letter: "!", label: msg("Missing"), className: "text-destructive-foreground" },
  conflicted: { letter: "C", label: msg("Conflicted"), className: "text-warning-foreground" },
  obstructed: { letter: "~", label: msg("Obstructed"), className: "text-warning-foreground" },
  incomplete: { letter: "!", label: msg("Incomplete"), className: "text-warning-foreground" },
  unchanged: { letter: "", label: msg("Unchanged"), className: "text-muted-foreground" },
  unversioned: { letter: "?", label: msg("Unversioned"), className: "text-muted-foreground" },
};

/** Git users know a new file as untracked. */
export const statusPresentation = (status: WorkingCopyEntryStatus, isGit: boolean) =>
  isGit && status === "unversioned"
    ? { letter: "U", label: msg("Untracked"), className: "text-success-foreground" }
    : STATUS_PRESENTATION[status];
