import { workingCopyLocationLabel } from "@t3tools/client-runtime/state/working-copy";
import type { WorkingCopyEntry, WorkingCopyLineCounts } from "@t3tools/contracts/workingCopy";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { StartTruncatedPath } from "../StartTruncatedPath";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { Textarea } from "../ui/textarea";
import { useDiffTotalFormat } from "../chat/DiffStatLabel";
import { StatusLetter } from "./StatusLetter";

/** The commit dialog of Git actions, for SVN. It shares its ticks and message with the panel. */
export function WorkingCopyCommitDialog(props: {
  readonly name: string;
  readonly location: string;
  /** What a commit can take. */
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
  readonly lineCounts: ReadonlyMap<string, WorkingCopyLineCounts["files"][number]>;
  readonly isIncluded: (entry: WorkingCopyEntry) => boolean;
  readonly include: (paths: ReadonlyArray<string>, included: boolean) => void;
  readonly message: string;
  readonly onMessageChange: (message: string) => void;
  readonly canCommit: boolean;
  readonly onCommit: () => void;
  readonly onClose: () => void;
}) {
  const { entries, isIncluded } = props;
  const gt = useGT();
  const formatTotal = useDiffTotalFormat();
  const [isEditing, setIsEditing] = useState(false);
  const selected = entries.filter(isIncluded);
  const allSelected = selected.length === entries.length;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Commit changes</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The commit goes straight to the SVN repository. Leave the message blank to
              auto-generate one.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
              <span className="text-muted-foreground">
                <T context="the folder a commit runs in">Folder</T>
              </span>
              <span dir="ltr" className="min-w-0 truncate font-medium">
                {props.name}
              </span>
              <span className="text-muted-foreground">
                <T context="where the folder lives in its SVN repository">Location</T>
              </span>
              <span dir="ltr" className="min-w-0 font-medium wrap-anywhere">
                {workingCopyLocationLabel(props.location)}
              </span>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {isEditing ? (
                    <Checkbox
                      aria-label={gt`Include all files`}
                      checked={allSelected}
                      indeterminate={!allSelected && selected.length > 0}
                      onCheckedChange={() =>
                        props.include(
                          entries.map((entry) => entry.path),
                          !allSelected,
                        )
                      }
                    />
                  ) : null}
                  <span className="text-muted-foreground">
                    <T>Files</T>
                  </span>
                  {allSelected || isEditing ? null : (
                    <span className="text-muted-foreground">
                      {gt`(${{ selected: selected.length }} of ${{ total: entries.length }})`}
                    </span>
                  )}
                </div>
                <Button variant="ghost" size="xs" onClick={() => setIsEditing(!isEditing)}>
                  {isEditing ? (
                    <T context="button, finish editing the file list">Done</T>
                  ) : (
                    <T context="verb">Edit</T>
                  )}
                </Button>
              </div>
              <div className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                <ScrollArea>
                  <div className="space-y-1 p-1">
                    {entries.map((entry) => {
                      const included = isIncluded(entry);
                      const counts = props.lineCounts.get(entry.path);
                      return (
                        <label
                          key={entry.path}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono hover:bg-accent/50"
                        >
                          {isEditing ? (
                            <Checkbox
                              aria-label={gt`Include ${{ path: entry.path }}`}
                              checked={included}
                              onCheckedChange={() => props.include([entry.path], !included)}
                            />
                          ) : null}
                          <StartTruncatedPath
                            path={entry.path}
                            className={`flex-1${included ? "" : " text-muted-foreground"}`}
                          />
                          {!included ? (
                            <span className="shrink-0 text-muted-foreground">
                              <T>Excluded</T>
                            </span>
                          ) : counts ? (
                            <span className="shrink-0">
                              <span className="text-diff-addition">
                                +{formatTotal(counts.additions)}
                              </span>
                              <span className="text-muted-foreground"> / </span>
                              <span className="text-diff-deletion">
                                -{formatTotal(counts.deletions)}
                              </span>
                            </span>
                          ) : null}
                          <StatusLetter status={entry.status} />
                        </label>
                      );
                    })}
                  </div>
                </ScrollArea>
              </div>
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium">
              <T>Commit message (optional)</T>
            </p>
            <Textarea
              value={props.message}
              onChange={(event) => props.onMessageChange(event.target.value)}
              aria-label={gt`Commit message (optional)`}
              placeholder={gt`Leave empty to auto-generate`}
              size="sm"
            />
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" size="sm" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={!props.canCommit} onClick={props.onCommit}>
            <T context="verb">Commit</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
