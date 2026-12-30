import {
  groupWorkingCopyEntries,
  isCommittable,
  isCommittedByDefault,
  type WorkingCopyGroup,
  type WorkingCopyTreeRow,
  workingCopyEntryKey,
  workingCopyLocationLabel,
  workingCopyTreeRows,
} from "@t3tools/client-runtime/state/working-copy";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  withoutConflictLeftovers,
  type WorkingCopyEntry,
  type WorkingCopyStash,
  type WorkingCopyStatus,
} from "@t3tools/contracts/workingCopy";
import { LegendList } from "@legendapp/list/react";
import * as Predicate from "effect/Predicate";
import { T, useGT } from "gt-react";
import { FilePenLineIcon, FolderTreeIcon, ListIcon } from "lucide-react";
import { useState, type KeyboardEvent, type MouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { cn } from "~/lib/utils";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { MiddleTruncate } from "../ui/middle-truncate";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { IconAction } from "./IconAction";
import { NewChangelistDialog } from "./NewChangelistDialog";
import { useGitRemoteActions } from "./useGitRemoteActions";
import { useWorkingCopyEntryActions } from "./useWorkingCopyEntryActions";
import { useWorkingCopyEntryMenu } from "./useWorkingCopyEntryMenu";
import { WorkingCopyCommitBox, WorkingCopyUpdateButton } from "./WorkingCopyCommitBox";
import { WorkingCopyFileDiff } from "./WorkingCopyFileDiff";
import { WorkingCopyGraph } from "./WorkingCopyGraph";
import { WorkingCopyHistory, WorkingCopyStashView } from "./WorkingCopyHistory";
import { useWorkingCopyDraft, useWorkingCopyPanelView } from "./workingCopyPanelStore";
import { type CommitChoice, EntryRow, FolderRow, GroupRow } from "./WorkingCopyRows";
import { SectionHeader, SectionResizer } from "./WorkingCopySection";
import { WorkingCopyStashMenu } from "./WorkingCopyStashMenu";

type Row = { readonly key: string } & (
  | { readonly kind: "group"; readonly group: WorkingCopyGroup }
  | {
      readonly kind: "folder";
      readonly folder: Extract<WorkingCopyTreeRow, { readonly kind: "folder" }>;
    }
  | { readonly kind: "entry"; readonly entry: WorkingCopyEntry; readonly depth: number | null }
  | { readonly kind: "message"; readonly text: string }
);

export default function WorkingCopyPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  /** Changes when the agent may have changed files. */
  readonly workspaceRevision: string | null;
  readonly onOpenFile: (relativePath: string) => void;
}) {
  const { environmentId, cwd, workspaceRevision } = props;
  const gt = useGT();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const status = useEnvironmentQuery(
    cwd === null
      ? null
      : revisionedQuery(
          workingCopyEnvironment.status({ environmentId, input: { cwd } }),
          workspaceRevision ?? undefined,
        ),
  );

  const [historyPath, setHistoryPath] = useState<string | null>(null);
  const [openStash, setOpenStash] = useState<WorkingCopyStash | null>(null);

  if (cwd !== null && openStash !== null) {
    return (
      <WorkingCopyStashView
        environmentId={environmentId}
        cwd={cwd}
        stash={openStash}
        onClose={() => setOpenStash(null)}
      />
    );
  }
  if (cwd !== null && historyPath !== null) {
    return (
      <WorkingCopyHistory
        key={historyPath}
        environmentId={environmentId}
        cwd={cwd}
        path={historyPath}
        onClose={() => setHistoryPath(null)}
      />
    );
  }
  if (status.data === null || cwd === null) {
    if (cwd !== null && status.error === null) {
      return (
        <div className="flex flex-1 items-center justify-center">
          <Spinner aria-label={gt`Reading the working copy`} />
        </div>
      );
    }
    const clientMissing = Predicate.isTagged(status.failure, "VcsProcessSpawnError");
    return (
      <PanelMessage
        title={clientMissing ? gt`SVN is not installed` : gt`Could not read the working copy`}
        description={
          clientMissing
            ? gt`T3 Code needs the svn command. In the TortoiseSVN installer, turn on "command line client tools", then restart T3 Code.`
            : (status.error ?? gt`Open a project first.`)
        }
        onRetry={status.refresh}
      />
    );
  }
  const { workingCopy } = status.data;
  if (workingCopy === null) {
    return (
      <PanelMessage
        title={gt`No source control`}
        description={gt`This project's folder is in neither a Git repository nor an SVN working copy.`}
        onRetry={status.refresh}
      />
    );
  }

  return (
    <WorkingCopyChanges
      environmentId={environmentId}
      cwd={cwd}
      workspaceRevision={workspaceRevision}
      workingCopy={workingCopy}
      status={status}
      selectedPath={selectedPath}
      onSelect={setSelectedPath}
      onOpenFile={props.onOpenFile}
      onShowHistory={setHistoryPath}
      onShowStash={setOpenStash}
    />
  );
}

function WorkingCopyChanges(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly workspaceRevision: string | null;
  readonly workingCopy: WorkingCopyStatus;
  readonly status: Pick<EnvironmentQueryView<unknown, unknown>, "error" | "isPending" | "refresh">;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string | null) => void;
  readonly onOpenFile: (relativePath: string) => void;
  readonly onShowHistory: (path: string) => void;
  readonly onShowStash: (stash: WorkingCopyStash) => void;
}) {
  const { environmentId, cwd, workspaceRevision, workingCopy, status, selectedPath, onSelect } =
    props;
  const gt = useGT();
  const [newChangelistFor, setNewChangelistFor] = useState<ReadonlyArray<WorkingCopyEntry> | null>(
    null,
  );
  const actions = useWorkingCopyEntryActions({
    environmentId,
    cwd,
    provider: workingCopy.provider,
  });
  const draft = useWorkingCopyDraft(environmentId, cwd);
  const view = useWorkingCopyPanelView();
  const [openRevisionFile, setOpenRevisionFile] = useState<string | null>(null);
  const isGit = workingCopy.provider === "git";
  const remote = useGitRemoteActions({ environmentId, cwd, onDone: status.refresh });
  const entries = isGit ? workingCopy.entries : withoutConflictLeftovers(workingCopy.entries);
  const groups = groupWorkingCopyEntries(entries, workingCopy.provider);
  const stagedCount = entries.filter((entry) => entry.staged).length;
  const choice: CommitChoice = {
    isIncluded: (entry) =>
      isCommittable(entry) && (draft.choices.get(entry.path) ?? isCommittedByDefault(entry)),
    include: draft.include,
  };
  const paths = entries.filter(choice.isIncluded).map((entry) => entry.path);
  const showMenu = useWorkingCopyEntryMenu({
    actions,
    changelists: groups.flatMap((group) => (group.kind === "changelist" ? [group.name] : [])),
    onNewChangelist: setNewChangelistFor,
    onShowHistory: props.onShowHistory,
  });
  const openMenu = (
    entry: WorkingCopyEntry | null,
    entries: ReadonlyArray<WorkingCopyEntry>,
    event: MouseEvent<HTMLElement>,
  ) =>
    void showMenu(
      entry,
      entries,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );

  const folderKey = (group: WorkingCopyGroup, folder: string) => `${group.key}/${folder}`;
  const changeRows = groups.flatMap((group): ReadonlyArray<Row> => {
    const title: Row = { key: group.key, kind: "group", group };
    if (draft.collapsed.has(group.key)) return [title];
    const rows: ReadonlyArray<WorkingCopyTreeRow | { kind: "flat"; entry: WorkingCopyEntry }> =
      view.treeView
        ? workingCopyTreeRows(group.entries, (folder) =>
            draft.collapsed.has(folderKey(group, folder)),
          )
        : group.entries.map((entry) => ({ kind: "flat", entry }));
    return [
      title,
      ...rows.map((row): Row =>
        row.kind === "folder"
          ? { key: folderKey(group, row.path), kind: "folder", folder: row }
          : {
              key: `entry:${workingCopyEntryKey(row.entry)}`,
              kind: "entry",
              entry: row.entry,
              depth: row.kind === "flat" ? null : row.depth,
            },
      ),
    ];
  });
  const visible = changeRows.flatMap((row) => (row.kind === "entry" ? [row.entry] : []));
  const selected =
    workingCopy.entries.find((entry) => workingCopyEntryKey(entry) === selectedPath) ?? null;
  const shownEntries = workingCopy.entries.length;
  const { totalEntries } = workingCopy;
  const rows: ReadonlyArray<Row> = [
    ...(shownEntries === 0
      ? [{ key: "clean", kind: "message" as const, text: gt`No local changes` }]
      : changeRows),
    ...(totalEntries > shownEntries
      ? [
          {
            key: "cut-off",
            kind: "message" as const,
            text: gt`Showing the first ${{ shownEntries }} of ${{ totalEntries }} changes.`,
          },
        ]
      : []),
  ];
  // A diff takes the room of the other half, whose title closes it again.
  const changesOpen = view.changesOpen && openRevisionFile === null;
  const graphOpen = view.graphOpen && selected === null;
  const isSplit = changesOpen && graphOpen;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0 || selected === null) return;
    event.preventDefault();
    const next = visible[visible.indexOf(selected) + step];
    if (!next) return;
    onSelect(workingCopyEntryKey(next));
    event.currentTarget
      .querySelector<HTMLElement>(
        `[data-working-copy-path="${CSS.escape(workingCopyEntryKey(next))}"]`,
      )
      ?.focus();
  };

  const renderRow = (row: Row) => {
    switch (row.kind) {
      case "group":
        return (
          <GroupRow
            group={row.group}
            expanded={!draft.collapsed.has(row.key)}
            choice={isGit ? null : choice}
            actions={actions}
            onToggle={() => draft.toggleCollapsed(row.key)}
            onOpenMenu={(event) => openMenu(null, row.group.entries, event)}
          />
        );
      case "folder":
        return (
          <FolderRow
            folder={row.folder}
            expanded={!draft.collapsed.has(row.key)}
            choice={isGit ? null : choice}
            actions={actions}
            onToggle={() => draft.toggleCollapsed(row.key)}
            onOpenMenu={(event) => openMenu(row.folder.entry, row.folder.entries, event)}
          />
        );
      case "entry": {
        const { entry } = row;
        const key = workingCopyEntryKey(entry);
        return (
          <EntryRow
            entry={entry}
            depth={row.depth}
            selected={key === selectedPath}
            choice={isGit ? null : choice}
            actions={actions}
            onSelect={() => onSelect(selectedPath === key ? null : key)}
            onOpenFile={entry.path.startsWith("../") ? null : () => props.onOpenFile(entry.path)}
            onOpenMenu={(event) => openMenu(entry, [entry], event)}
          />
        );
      }
      case "message":
        return (
          <p
            className="whitespace-pre-wrap px-2 py-1.5 text-muted-foreground text-xs wrap-anywhere"
            dir={textDirection(row.text)}
          >
            {row.text}
          </p>
        );
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <section
        aria-label={gt`Changes`}
        className={cn("flex min-h-0 flex-col", changesOpen ? "flex-1" : "shrink-0")}
        style={isSplit ? { flexGrow: 1 - view.graphShare } : undefined}
      >
        <SectionHeader
          title={gt`Changes`}
          expanded={changesOpen}
          onToggle={() => {
            setOpenRevisionFile(null);
            if (changesOpen) onSelect(null);
            view.set({ changesOpen: !changesOpen });
          }}
        >
          <span className="flex min-w-0 flex-1 text-muted-foreground">
            <MiddleTruncate value={workingCopyLocationLabel(workingCopy.location)} dir="ltr" />
          </span>
          {isGit ? null : <WorkingCopyUpdateButton environmentId={environmentId} cwd={cwd} />}
          <IconAction
            label={view.treeView ? gt`View as list` : gt`View as tree`}
            onClick={() => view.set({ treeView: !view.treeView })}
          >
            {view.treeView ? <ListIcon /> : <FolderTreeIcon />}
          </IconAction>
          <IconAction label={gt`Refresh`} onClick={status.refresh} disabled={status.isPending}>
            <RefreshIcon refreshing={status.isPending} />
          </IconAction>
          {isGit ? (
            <WorkingCopyStashMenu
              environmentId={environmentId}
              cwd={cwd}
              hasChanges={workingCopy.totalEntries > 0}
              hasStaged={stagedCount > 0}
              message={draft.message}
              onStashed={() => draft.setMessage("")}
              onShow={props.onShowStash}
            />
          ) : null}
        </SectionHeader>
        {changesOpen ? (
          <>
            <WorkingCopyCommitBox
              environmentId={environmentId}
              cwd={cwd}
              paths={isGit ? [] : paths}
              git={
                isGit
                  ? {
                      staged: stagedCount > 0,
                      count: stagedCount || workingCopy.totalEntries,
                      merging: workingCopy.merging,
                    }
                  : null
              }
              onPush={isGit && remote.hasRemote ? () => void remote.push() : null}
              onAbortMerge={workingCopy.merging ? () => void remote.abortMerge() : null}
              message={draft.message}
              onMessageChange={draft.setMessage}
              onCommitted={draft.clearCommit}
            />
            {status.error === null ? null : (
              <p role="alert" className="shrink-0 px-3 py-2 text-destructive-foreground text-xs">
                {status.error}
              </p>
            )}
            <div
              className={cn("min-h-0 flex-1", selected && "max-h-2/5 border-b border-border/60")}
              onKeyDown={onKeyDown}
            >
              <LegendList<Row>
                className="h-full p-1.5"
                aria-label={gt`Changed files`}
                data={rows}
                keyExtractor={(row) => row.key}
                extraData={[selectedPath, draft, actions.canChange]}
                estimatedItemSize={28}
                drawDistance={480}
                renderItem={({ item }) => renderRow(item)}
              />
            </div>
            {selected ? (
              <WorkingCopyFileDiff
                key={selectedPath}
                environmentId={environmentId}
                cwd={cwd}
                entry={selected}
                workspaceRevision={workspaceRevision}
                onOpenFile={props.onOpenFile}
                actions={actions}
                onOpenMenu={(event) => {
                  const bounds = event.currentTarget.getBoundingClientRect();
                  void showMenu(
                    selected,
                    [selected],
                    { x: bounds.left, y: bounds.bottom },
                    contextMenuSourceOf(event),
                  );
                }}
                onClose={() => onSelect(null)}
              />
            ) : null}
          </>
        ) : null}
      </section>
      {isSplit ? (
        <SectionResizer
          graphShare={view.graphShare}
          onResize={(graphShare) => view.set({ graphShare })}
        />
      ) : null}
      <WorkingCopyGraph
        key={workingCopy.location}
        environmentId={environmentId}
        cwd={cwd}
        workspaceRevision={[
          workingCopy.revision,
          workingCopy.ahead,
          workingCopy.behind,
          workspaceRevision,
        ].join(":")}
        git={isGit ? { ...remote, ahead: workingCopy.ahead, behind: workingCopy.behind } : null}
        expanded={graphOpen}
        onToggle={() => {
          onSelect(null);
          if (graphOpen) setOpenRevisionFile(null);
          view.set({ graphOpen: !graphOpen });
        }}
        openFilePath={openRevisionFile}
        onOpenFile={setOpenRevisionFile}
        style={isSplit ? { flexGrow: view.graphShare } : undefined}
      />
      {newChangelistFor === null ? null : (
        <NewChangelistDialog
          paths={newChangelistFor.map((file) => file.path)}
          onClose={() => setNewChangelistFor(null)}
          onCreate={(name) => {
            setNewChangelistFor(null);
            void actions.setChangelist(newChangelistFor, name);
          }}
        />
      )}
    </div>
  );
}

function PanelMessage(props: {
  readonly title: string;
  readonly description: string;
  readonly onRetry?: () => void;
}) {
  return (
    <Empty className="min-h-0">
      <EmptyMedia variant="icon">
        <FilePenLineIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.description}</EmptyDescription>
      </EmptyHeader>
      {props.onRetry ? (
        <Button size="sm" variant="outline" onClick={props.onRetry}>
          <T>Retry</T>
        </Button>
      ) : null}
    </Empty>
  );
}
