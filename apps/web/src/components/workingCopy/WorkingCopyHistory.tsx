import { LegendList } from "@legendapp/list/react";
import {
  layOutRevisions,
  type RevisionGraphRow,
} from "@t3tools/client-runtime/state/revision-graph";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkingCopyLogResult,
  WorkingCopyRevision,
  WorkingCopyRevisionFile,
  WorkingCopyRevisionRef,
  WorkingCopyStash,
} from "@t3tools/contracts/workingCopy";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  CircleDotIcon,
  CloudIcon,
  GitBranchIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { useState, type CSSProperties } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { textDirection } from "~/textDirection";
import { formatChatTimestampTooltip } from "~/timestampFormat";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { IconAction } from "./IconAction";
import { laneColor, RevisionLane } from "./GraphLane";
import { STATUS_PRESENTATION } from "./statusPresentation";
import { StatusLetter } from "./StatusLetter";
import { WorkingCopyDiffBody } from "./WorkingCopyDiffBody";

export const HISTORY_PAGE_SIZE = 100;
const ROW =
  "flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset";

type HistoryTarget = {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** Null for the whole folder. */
  readonly path: string | null;
  /** Its revisions are stashes. */
  readonly stash?: true;
};

const inputOf = ({ cwd, path, stash }: HistoryTarget) => ({
  cwd,
  ...(path === null ? {} : { path }),
  ...(stash ? { stash } : {}),
});

/** What a graph row leaves out: the number, who and when. */
export function useRevisionDetails() {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return ({ label, author, date }: WorkingCopyRevision) =>
    [label, author, date === "" ? "" : formatChatTimestampTooltip(date, timestampFormat)]
      .filter((part) => part !== "")
      .join(" · ");
}

const REF_ICONS = {
  current: CircleDotIcon,
  upstream: CloudIcon,
  base: CloudIcon,
  branch: GitBranchIcon,
  remote: CloudIcon,
  tag: TagIcon,
};
const MAX_REFS = 3;

function RefBadge(props: { readonly item: WorkingCopyRevisionRef; readonly iconOnly: boolean }) {
  const { name, kind } = props.item;
  const Icon = REF_ICONS[kind];
  const isNamed = kind === "current" || kind === "upstream" || kind === "base";
  return (
    <Badge
      size="sm"
      variant={isNamed ? "label" : "secondary"}
      style={isNamed ? ({ "--label": laneColor(kind) } as CSSProperties) : undefined}
    >
      <Icon aria-hidden />
      <span
        className={cn("max-w-28 truncate leading-normal", props.iconOnly && "sr-only")}
        dir="ltr"
      >
        {name}
      </span>
    </Badge>
  );
}

export function RevisionRow(props: {
  readonly row: RevisionGraphRow;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { row } = props;
  const { author, message, refs } = row.revision;
  const gt = useGT();
  const detailsOf = useRevisionDetails();
  const subject = message.split("\n")[0]!;
  const isCurrent = refs.some((ref) => ref.kind === "current");
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" />}
        aria-pressed={props.selected}
        aria-current={isCurrent ? "true" : undefined}
        onClick={props.onSelect}
        className={cn(ROW, "h-7", props.selected && "bg-accent")}
      >
        <RevisionLane row={row} />
        <span
          className={cn("min-w-0 truncate", isCurrent && "font-semibold")}
          dir={textDirection(subject)}
        >
          {subject === "" ? gt`No message` : subject}
        </span>
        <span className="min-w-8 shrink-[4] truncate text-muted-foreground">{author}</span>
        <span className="flex-1" />
        {refs.slice(0, MAX_REFS).map((ref, index) => (
          <RefBadge
            key={`${ref.kind}:${ref.name}`}
            item={ref}
            iconOnly={isCurrent && index > 0 && ref.kind !== "tag"}
          />
        ))}
        {refs.length > MAX_REFS ? (
          <Badge size="sm" variant="secondary">
            +{refs.length - MAX_REFS}
          </Badge>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        <div>{detailsOf(row.revision)}</div>
        {refs.length === 0 ? null : <div dir="ltr">{refs.map((ref) => ref.name).join(", ")}</div>}
        {row.isIncoming ? <div>{gt`Not in your folder yet.`}</div> : null}
        {message === "" ? null : (
          <div className="line-clamp-12 whitespace-pre-wrap" dir={textDirection(message)}>
            {message}
          </div>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

export function RevisionFileDiff(props: {
  readonly target: HistoryTarget;
  readonly revision: string;
  readonly file: WorkingCopyRevisionFile;
  readonly onClose: () => void;
}) {
  const { target, revision, file } = props;
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    workingCopyEnvironment.revisionDiff({
      environmentId: target.environmentId,
      input: { ...inputOf(target), revision, file: file.path },
    }),
  );
  return (
    <section
      aria-label={gt`Diff`}
      className="flex min-h-0 flex-1 flex-col border-t border-border/60"
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 pr-1.5 pl-3 text-xs">
        <MiddleTruncate value={file.path} dir="ltr" className="flex-1" />
        <IconAction label={gt`Close diff`} onClick={props.onClose}>
          <XIcon />
        </IconAction>
      </div>
      <WorkingCopyDiffBody
        diff={data}
        error={error}
        note={
          data?.content === "binary"
            ? gt`Binary file, so there is no text to compare.`
            : data?.content === "too-large"
              ? gt`This file is too large to show here.`
              : file.kind === "directory"
                ? gt`This is a folder, so there is no text to compare.`
                : file.copiedFrom === null
                  ? gt`The text is unchanged.`
                  : gt`Copied from ${{ path: file.copiedFrom }} without text changes.`
        }
      />
    </section>
  );
}

export function RevisionFileRow(props: {
  readonly file: WorkingCopyRevisionFile;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { file } = props;
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const status = STATUS_PRESENTATION[file.status];
  return (
    <button
      type="button"
      aria-pressed={props.selected}
      onClick={props.onSelect}
      className={cn(ROW, "h-7", props.selected && "bg-accent")}
    >
      <PierreEntryIcon
        pathValue={file.path}
        kind={file.kind}
        theme={resolvedTheme}
        className="size-3.5"
      />
      <MiddleTruncate value={file.path} dir="ltr" className="flex-1" />
      <span className="sr-only">{m(status.label)}</span>
      <StatusLetter status={file.status} />
    </button>
  );
}

function RevisionDetail(props: {
  readonly target: HistoryTarget;
  readonly entry: Pick<WorkingCopyRevision, "id" | "message">;
}) {
  const { target, entry } = props;
  const gt = useGT();
  const [openPath, setOpenPath] = useState<string | null>(null);
  const { data, error } = useEnvironmentQuery(
    workingCopyEnvironment.revisionFiles({
      environmentId: target.environmentId,
      input: { ...inputOf(target), revision: entry.id },
    }),
  );
  const openFile = data?.files.find((file) => file.path === openPath) ?? null;
  const shown = data?.files.length ?? 0;
  const total = data?.totalFiles ?? 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {entry.message.includes("\n") ? (
        <p
          className="max-h-32 shrink-0 overflow-auto whitespace-pre-wrap border-b border-border/60 px-3 py-2 text-xs wrap-anywhere"
          dir={textDirection(entry.message)}
        >
          {entry.message}
        </p>
      ) : null}
      {data === null ? (
        error === null ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner aria-label={gt`Loading changed files`} />
          </div>
        ) : (
          <p role="alert" className="p-3 text-destructive-foreground text-xs">
            {error}
          </p>
        )
      ) : (
        <div className={cn("min-h-0 flex-1", openFile && "max-h-2/5")}>
          <LegendList<WorkingCopyRevisionFile>
            className="h-full p-1.5"
            aria-label={gt`Changed files`}
            data={data.files}
            keyExtractor={(file) => file.path}
            extraData={openPath}
            estimatedItemSize={28}
            renderItem={({ item }) => (
              <RevisionFileRow
                file={item}
                selected={item.path === openPath}
                onSelect={() => setOpenPath(item.path === openPath ? null : item.path)}
              />
            )}
          />
        </div>
      )}
      {total > shown ? (
        <p className="shrink-0 border-t border-border/60 px-3 py-1.5 text-muted-foreground text-xs">
          {gt`Showing the first ${{ shown }} of ${{ total }} changes.`}
        </p>
      ) : null}
      {openFile === null ? null : (
        <RevisionFileDiff
          key={openFile.path}
          target={target}
          revision={entry.id}
          file={openFile}
          onClose={() => setOpenPath(null)}
        />
      )}
    </div>
  );
}

/** What a stash holds, to look at before applying it. */
export function WorkingCopyStashView(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly stash: WorkingCopyStash;
  readonly onClose: () => void;
}) {
  const { environmentId, cwd, stash } = props;
  const gt = useGT();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-1.5 text-xs">
        <IconAction label={gt`Back`} onClick={props.onClose}>
          <ArrowLeftIcon />
        </IconAction>
        <span className="shrink-0 font-medium">
          <T context="noun, Git changes put aside">Stash</T>
        </span>
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          dir={textDirection(stash.message)}
        >
          {stash.message}
        </span>
      </div>
      <RevisionDetail target={{ environmentId, cwd, path: null, stash: true }} entry={stash} />
    </div>
  );
}

/** The repository's revisions of the folder or of one file, and what each changed. */
export function WorkingCopyHistory(props: HistoryTarget & { readonly onClose: () => void }) {
  const { environmentId } = props;
  const gt = useGT();
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);
  // Stays on screen while a longer list loads.
  const [previous, setPrevious] = useState<WorkingCopyLogResult | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const log = useEnvironmentQuery(
    workingCopyEnvironment.log({ environmentId, input: { ...inputOf(props), limit } }),
  );
  const shownLog = log.data ?? previous;
  const revisions = shownLog === null ? [] : layOutRevisions(shownLog, { linear: true });
  const selectedEntry = shownLog?.revisions.find((entry) => entry.id === selected) ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-1.5 text-xs">
        <IconAction label={gt`Back`} onClick={props.onClose}>
          <ArrowLeftIcon />
        </IconAction>
        <span className="shrink-0 font-medium">
          <T>History</T>
        </span>
        <span className="flex min-w-0 flex-1 text-muted-foreground">
          <MiddleTruncate value={props.path ?? ""} dir="ltr" />
        </span>
        <IconAction label={gt`Refresh`} onClick={log.refresh} disabled={log.isPending}>
          <RefreshIcon refreshing={log.isPending} />
        </IconAction>
      </div>
      {log.error === null ? null : (
        <p role="alert" className="shrink-0 px-3 py-2 text-destructive-foreground text-xs">
          {log.error}
        </p>
      )}
      {revisions.length === 0 ? (
        log.data === null && log.error === null ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner aria-label={gt`Loading history`} />
          </div>
        ) : null
      ) : (
        <div
          className={cn("min-h-0 flex-1", selectedEntry && "max-h-2/5 border-b border-border/60")}
        >
          <LegendList<RevisionGraphRow>
            className="h-full p-1.5"
            aria-label={gt`Revisions`}
            data={revisions}
            keyExtractor={({ revision }) => revision.id}
            extraData={selected}
            estimatedItemSize={28}
            renderItem={({ item }) => (
              <RevisionRow
                row={item}
                selected={item.revision.id === selected}
                onSelect={() =>
                  setSelected(item.revision.id === selected ? null : item.revision.id)
                }
              />
            )}
            ListFooterComponent={
              log.data?.hasMore ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setPrevious(shownLog);
                    setLimit(limit + HISTORY_PAGE_SIZE);
                  }}
                >
                  <T>Show more</T>
                </Button>
              ) : null
            }
          />
        </div>
      )}
      {selectedEntry === null ? null : (
        <RevisionDetail key={selectedEntry.id} target={props} entry={selectedEntry} />
      )}
    </div>
  );
}
