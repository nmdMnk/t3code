import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkingCopyEntry,
  WorkingCopyFileDiffResult,
  WorkingCopyResolution,
} from "@t3tools/contracts/workingCopy";
import { T, useGT } from "gt-react";
import {
  EllipsisIcon,
  ExternalLinkIcon,
  MinusIcon,
  PlusIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import type { MouseEvent } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { IconAction } from "./IconAction";
import type { WorkingCopyEntryActions } from "./useWorkingCopyEntryActions";
import { WorkingCopyDiffBody } from "./WorkingCopyDiffBody";

function DiffNote(props: {
  readonly content: Exclude<WorkingCopyFileDiffResult["content"], "text">;
  readonly entry: WorkingCopyEntry;
  readonly isGit: boolean;
}) {
  const gt = useGT();
  const { entry } = props;
  switch (props.content) {
    case "binary":
      return gt`Binary file, so there is no text to compare.`;
    case "directory":
      return entry.status === "unversioned"
        ? props.isGit
          ? gt`This folder is a Git repository of its own.`
          : gt`This folder is not in SVN yet.`
        : gt`This is a folder, so there is no text to compare.`;
    case "missing":
      return gt`This file is gone from disk, but SVN was not told to delete it.`;
    case "too-large":
      return gt`This file is too large to show here.`;
    case "unchanged":
      return entry.movedFrom === null
        ? gt`The text is unchanged.`
        : gt`Moved from ${{ path: entry.movedFrom }} without text changes.`;
  }
}

function ConflictBar(props: {
  readonly isGit: boolean;
  readonly treeConflict: boolean;
  readonly disabled: boolean;
  readonly onResolve: (resolution: WorkingCopyResolution) => void;
}) {
  const { disabled, onResolve } = props;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2 text-xs">
      <span className="min-w-40 flex-1 text-warning-foreground">
        {props.isGit ? (
          props.treeConflict ? (
            <T>
              Added, moved or deleted on one side only. Edit or delete the file, then mark it as
              resolved.
            </T>
          ) : (
            <T>Both sides changed this file.</T>
          )
        ) : props.treeConflict ? (
          <T>
            Moved or deleted on one side and changed on the other. Mark it as resolved to keep your
            files, or revert to take the repository's.
          </T>
        ) : (
          <T>Your changes clash with the repository's.</T>
        )}
      </span>
      {props.treeConflict ? null : (
        <>
          <Button size="xs" variant="outline" disabled={disabled} onClick={() => onResolve("mine")}>
            {props.isGit ? <T>Accept current</T> : <T>Use mine</T>}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={() => onResolve("theirs")}
          >
            {props.isGit ? <T>Accept incoming</T> : <T>Use theirs</T>}
          </Button>
        </>
      )}
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => onResolve("current")}>
        <T>Mark as resolved</T>
      </Button>
    </div>
  );
}

export function WorkingCopyFileDiff(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly entry: WorkingCopyEntry;
  readonly workspaceRevision: string | null;
  readonly actions: WorkingCopyEntryActions;
  readonly onOpenMenu: (event: MouseEvent<HTMLElement>) => void;
  readonly onOpenFile: (relativePath: string) => void;
  readonly onClose: () => void;
}) {
  const { environmentId, cwd, entry, actions } = props;
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    revisionedQuery(
      workingCopyEnvironment.fileDiff({
        environmentId,
        input: { cwd, path: entry.path, staged: entry.staged },
      }),
      props.workspaceRevision ?? undefined,
    ),
  );
  const canOpen =
    !entry.path.startsWith("../") &&
    entry.kind === "file" &&
    entry.status !== "deleted" &&
    entry.status !== "missing";
  return (
    <section aria-label={gt`Diff`} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 pr-1.5 pl-3 text-xs">
        <MiddleTruncate value={entry.path} dir="ltr" className="flex-1" />
        {actions.isGit ? (
          entry.staged ? (
            <IconAction
              label={gt`Unstage changes`}
              disabled={!actions.canChange}
              onClick={() => void actions.setStaged([entry], false)}
            >
              <MinusIcon />
            </IconAction>
          ) : entry.status === "conflicted" ? null : (
            <>
              <IconAction
                label={gt`Discard changes`}
                disabled={!actions.canChange}
                onClick={() => void actions.discard([entry])}
              >
                <Undo2Icon />
              </IconAction>
              <IconAction
                label={gt`Stage changes`}
                disabled={!actions.canChange}
                onClick={() => void actions.setStaged([entry], true)}
              >
                <PlusIcon />
              </IconAction>
            </>
          )
        ) : entry.status === "unversioned" ? (
          <IconAction
            label={gt`Add to SVN`}
            disabled={!actions.canChange}
            onClick={() => void actions.add([entry])}
          >
            <PlusIcon />
          </IconAction>
        ) : entry.status === "unchanged" ? null : (
          <IconAction
            label={gt`Revert changes`}
            disabled={!actions.canChange}
            onClick={() => void actions.revert([entry])}
          >
            <Undo2Icon />
          </IconAction>
        )}
        {canOpen ? (
          <IconAction label={gt`Open file`} onClick={() => props.onOpenFile(entry.path)}>
            <ExternalLinkIcon />
          </IconAction>
        ) : null}
        <IconAction label={gt`More actions`} onClick={props.onOpenMenu}>
          <EllipsisIcon />
        </IconAction>
        <IconAction label={gt`Close diff`} onClick={props.onClose}>
          <XIcon />
        </IconAction>
      </div>
      {entry.status === "conflicted" ? (
        <ConflictBar
          isGit={actions.isGit}
          treeConflict={entry.treeConflict}
          disabled={!actions.canChange}
          onResolve={(resolution) => void actions.resolve(entry, resolution)}
        />
      ) : null}
      <WorkingCopyDiffBody
        diff={data}
        error={error}
        note={
          data === null || data.content === "text" ? null : (
            <DiffNote content={data.content} entry={entry} isGit={actions.isGit} />
          )
        }
      />
    </section>
  );
}
