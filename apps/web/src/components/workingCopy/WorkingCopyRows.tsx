import type {
  WorkingCopyGroup,
  WorkingCopyTreeRow,
} from "@t3tools/client-runtime/state/working-copy";
import { isCommittable, workingCopyEntryKey } from "@t3tools/client-runtime/state/working-copy";
import type { WorkingCopyEntry } from "@t3tools/contracts/workingCopy";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, FileIcon, LockIcon, MinusIcon, PlusIcon, Undo2Icon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { openContextMenuFromKeyboard } from "~/contextMenuSource";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { IconAction } from "./IconAction";
import { statusPresentation } from "./statusPresentation";
import { StatusDot, StatusLetter } from "./StatusLetter";
import type { WorkingCopyEntryActions } from "./useWorkingCopyEntryActions";

const ROW_BUTTON =
  "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset";

/** What the ticks of a row read and write. */
export type CommitChoice = {
  readonly isIncluded: (entry: WorkingCopyEntry) => boolean;
  readonly include: (paths: ReadonlyArray<string>, included: boolean) => void;
};

function Row(props: {
  readonly selected?: boolean;
  readonly children: ReactNode;
  readonly onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  return (
    <div
      onContextMenu={props.onContextMenu}
      className={cn(
        "group/row flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-xs hover:bg-accent",
        props.selected && "bg-accent",
      )}
    >
      {props.children}
    </div>
  );
}

function IncludeCheckbox(props: {
  readonly label: string;
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
  /** Null for Git, which commits what is staged. */
  readonly choice: CommitChoice | null;
}) {
  const { choice } = props;
  if (choice === null) return null;
  const entries = props.entries.filter(isCommittable);
  // Keeps the names in line where there is nothing to tick.
  if (entries.length === 0) return <span className="size-4 shrink-0" />;
  const included = entries.filter(choice.isIncluded).length;
  const all = included === entries.length;
  return (
    <Checkbox
      aria-label={props.label}
      checked={all}
      indeterminate={!all && included > 0}
      onCheckedChange={() =>
        choice.include(
          entries.map((entry) => entry.path),
          !all,
        )
      }
    />
  );
}

/** The buttons a row shows while the pointer or the focus is on it. */
function RowActions(props: {
  readonly entries: ReadonlyArray<WorkingCopyEntry>;
  readonly actions: WorkingCopyEntryActions;
  readonly onOpenFile?: (() => void) | undefined;
}) {
  const { entries, actions, onOpenFile } = props;
  const gt = useGT();
  const unversioned = entries.filter((entry) => entry.status === "unversioned");
  const shown =
    "hidden shrink-0 items-center gap-0.5 any-pointer-coarse:flex group-focus-within/row:flex group-any-hover/row:flex";
  const openFile =
    onOpenFile === undefined ? null : (
      <IconAction size="icon-micro" label={gt`Open file`} onClick={onOpenFile}>
        <FileIcon />
      </IconAction>
    );
  if (actions.isGit) {
    const several = entries.length > 1;
    const staged = entries.some((entry) => entry.staged);
    const isConflicted = entries.some((entry) => entry.status === "conflicted");
    return (
      <span className={shown}>
        {openFile}
        {staged ? (
          <IconAction
            size="icon-micro"
            label={several ? gt`Unstage all changes` : gt`Unstage changes`}
            disabled={!actions.canChange}
            onClick={() => void actions.setStaged(entries, false)}
          >
            <MinusIcon />
          </IconAction>
        ) : isConflicted ? null : (
          <>
            <IconAction
              size="icon-micro"
              label={several ? gt`Discard all changes` : gt`Discard changes`}
              disabled={!actions.canChange}
              onClick={() => void actions.discard(entries)}
            >
              <Undo2Icon />
            </IconAction>
            <IconAction
              size="icon-micro"
              label={several ? gt`Stage all changes` : gt`Stage changes`}
              disabled={!actions.canChange}
              onClick={() => void actions.setStaged(entries, true)}
            >
              <PlusIcon />
            </IconAction>
          </>
        )}
      </span>
    );
  }
  const changed = entries.filter(
    (entry) => entry.status !== "unversioned" && entry.status !== "unchanged",
  );
  return (
    <span className={shown}>
      {openFile}
      {changed.length === 0 ? null : (
        <IconAction
          size="icon-micro"
          label={entries.length > 1 ? gt`Revert all changes` : gt`Revert changes`}
          disabled={!actions.canChange}
          onClick={() => void actions.revert(changed)}
        >
          <Undo2Icon />
        </IconAction>
      )}
      {unversioned.length === 0 ? null : (
        <IconAction
          size="icon-micro"
          label={entries.length > 1 ? gt`Add all to SVN` : gt`Add to SVN`}
          disabled={!actions.canChange}
          onClick={() => void actions.add(unversioned)}
        >
          <PlusIcon />
        </IconAction>
      )}
    </span>
  );
}

function Chevron({ expanded }: { readonly expanded: boolean }) {
  return (
    <ChevronDownIcon
      aria-hidden
      className={cn("size-3.5 shrink-0 text-muted-foreground", !expanded && "-rotate-90")}
    />
  );
}

function useGroupTitle({ kind, name }: WorkingCopyGroup, isGit: boolean) {
  const gt = useGT();
  switch (kind) {
    case "conflicts":
      return isGit ? gt`Merge changes` : gt`Conflicts`;
    case "staged":
      return gt`Staged changes`;
    case "changes":
      return gt`Changes`;
    case "changelist":
      return gt`Changelist: ${{ name }}`;
    case "external":
      return gt`External: ${{ name }}`;
    case "locked":
      return gt`Locked`;
    case "unversioned":
      return gt`Unversioned`;
  }
}

export function GroupRow(props: {
  readonly group: WorkingCopyGroup;
  readonly expanded: boolean;
  /** Null for Git, which commits what is staged. */
  readonly choice: CommitChoice | null;
  readonly actions: WorkingCopyEntryActions;
  readonly onToggle: () => void;
  readonly onOpenMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const { group, expanded } = props;
  const gt = useGT();
  const title = useGroupTitle(group, props.actions.isGit);
  return (
    <Row
      onContextMenu={(event) => {
        event.preventDefault();
        props.onOpenMenu(event);
      }}
    >
      <IncludeCheckbox
        label={gt`Include ${{ path: title }}`}
        entries={group.entries}
        choice={props.choice}
      />
      <button
        type="button"
        aria-expanded={expanded}
        onClick={props.onToggle}
        onKeyDown={openContextMenuFromKeyboard}
        className={cn(ROW_BUTTON, "cursor-pointer font-medium")}
      >
        <Chevron expanded={expanded} />
        <span className="truncate">{title}</span>
      </button>
      <RowActions entries={group.entries} actions={props.actions} />
      <Badge size="sm" variant="secondary">
        {group.entries.length}
      </Badge>
    </Row>
  );
}

export function FolderRow(props: {
  readonly folder: Extract<WorkingCopyTreeRow, { readonly kind: "folder" }>;
  readonly expanded: boolean;
  /** Null for Git, which commits what is staged. */
  readonly choice: CommitChoice | null;
  readonly actions: WorkingCopyEntryActions;
  readonly onToggle: () => void;
  readonly onOpenMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const { folder, expanded } = props;
  const { entry } = folder;
  const { resolvedTheme } = useTheme();
  const gt = useGT();
  return (
    <Row
      onContextMenu={(event) => {
        event.preventDefault();
        props.onOpenMenu(event);
      }}
    >
      <IncludeCheckbox
        label={gt`Include ${{ path: folder.path }}`}
        entries={folder.entries}
        choice={props.choice}
      />
      <button
        type="button"
        aria-expanded={expanded}
        onClick={props.onToggle}
        onKeyDown={openContextMenuFromKeyboard}
        className={cn(ROW_BUTTON, "cursor-pointer")}
        style={{ paddingInlineStart: folder.depth * 12 }}
      >
        <Chevron expanded={expanded} />
        <PierreEntryIcon
          pathValue={folder.path}
          kind="directory"
          theme={resolvedTheme}
          className="size-3.5"
        />
        <span dir="ltr" className="truncate">
          {folder.name}
        </span>
      </button>
      <RowActions entries={folder.entries} actions={props.actions} />
      {entry === null ? (
        <StatusDot entries={folder.entries} isGit={props.actions.isGit} />
      ) : (
        <StatusLetter status={entry.status} isGit={props.actions.isGit} />
      )}
    </Row>
  );
}

export function EntryRow(props: {
  readonly entry: WorkingCopyEntry;
  /** Null in the plain list, which names the folder beside the file. */
  readonly depth: number | null;
  readonly selected: boolean;
  /** Null for Git, which commits what is staged. */
  readonly choice: CommitChoice | null;
  readonly actions: WorkingCopyEntryActions;
  readonly onSelect: () => void;
  /** Null for a file outside the project. */
  readonly onOpenFile: (() => void) | null;
  readonly onOpenMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const { entry, depth } = props;
  const gt = useGT();
  const m = useMessages();
  const label = m(statusPresentation(entry.status, props.actions.isGit).label);
  const { resolvedTheme } = useTheme();
  const slash = entry.path.lastIndexOf("/");
  const gone = entry.status === "deleted" || entry.status === "missing";
  const details = [
    entry.path,
    label,
    ...(entry.locked ? [gt`Locked by this working copy`] : []),
    ...(entry.propertiesModified ? [gt`Properties changed`] : []),
    ...(entry.treeConflict ? [gt`Tree conflict`] : []),
    ...(entry.movedFrom === null ? [] : [gt`Moved from ${{ path: entry.movedFrom }}`]),
    ...(entry.movedTo === null ? [] : [gt`Moved to ${{ path: entry.movedTo }}`]),
  ];
  return (
    <Row
      selected={props.selected}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onOpenMenu(event);
      }}
    >
      <IncludeCheckbox
        label={gt`Include ${{ path: entry.path }}`}
        entries={[entry]}
        choice={props.choice}
      />
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" />}
          data-working-copy-path={workingCopyEntryKey(entry)}
          aria-pressed={props.selected}
          onClick={props.onSelect}
          onKeyDown={openContextMenuFromKeyboard}
          className={ROW_BUTTON}
          style={depth === null ? undefined : { paddingInlineStart: depth * 12 + 20 }}
        >
          <span className="sr-only">{label}</span>
          <PierreEntryIcon
            pathValue={entry.path}
            kind={entry.kind}
            theme={resolvedTheme}
            className="size-3.5"
          />
          <span dir="ltr" className={cn("max-w-[70%] shrink-0 truncate", gone && "line-through")}>
            {entry.path.slice(slash + 1)}
          </span>
          {depth === null ? (
            <span className="flex min-w-0 flex-1 text-muted-foreground">
              <MiddleTruncate
                value={entry.path.slice(0, Math.max(slash, 0))}
                showTitle={false}
                dir="ltr"
              />
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="left" sideOffset={36}>
          {details.map((detail) => (
            <div key={detail}>{detail}</div>
          ))}
        </TooltipPopup>
      </Tooltip>
      <RowActions
        entries={[entry]}
        actions={props.actions}
        onOpenFile={
          entry.kind === "file" && !gone && props.onOpenFile !== null ? props.onOpenFile : undefined
        }
      />
      {entry.locked ? (
        <LockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
      <StatusLetter status={entry.status} isGit={props.actions.isGit} />
    </Row>
  );
}
