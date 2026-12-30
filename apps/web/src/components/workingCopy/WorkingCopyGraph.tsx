import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  layOutRevisions,
  type RevisionGraphRow,
} from "@t3tools/client-runtime/state/revision-graph";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkingCopyLogResult, WorkingCopyRevisionFile } from "@t3tools/contracts/workingCopy";
import { T, useGT } from "gt-react";
import {
  ArrowDownToDotIcon,
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  LocateFixedIcon,
} from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { IconAction } from "./IconAction";
import { PassingLanes } from "./GraphLane";
import type { GitRemoteActions } from "./useGitRemoteActions";
import {
  HISTORY_PAGE_SIZE,
  RevisionFileDiff,
  RevisionFileRow,
  RevisionRow,
  useRevisionDetails,
} from "./WorkingCopyHistory";
import { SectionHeader } from "./WorkingCopySection";

type Row = { readonly key: string } & (
  | { readonly kind: "revision"; readonly graph: RevisionGraphRow }
  | {
      readonly kind: "file";
      readonly graph: RevisionGraphRow;
      readonly file: WorkingCopyRevisionFile;
    }
  | { readonly kind: "message"; readonly graph: RevisionGraphRow; readonly text: string }
  | { readonly kind: "loading"; readonly graph: RevisionGraphRow }
  | { readonly kind: "more" }
);

const EMPTY_LOG: WorkingCopyLogResult = { revisions: [], incoming: [], hasMore: false };

/** The folder's revisions, those still on the server included, and what each changed. */
export function WorkingCopyGraph(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** Changes when the folder may have other revisions. */
  readonly workspaceRevision: string;
  /** Null for SVN, whose Update and Commit reach the server by themselves. */
  readonly git:
    | (GitRemoteActions & { readonly ahead: number | null; readonly behind: number | null })
    | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** The file whose diff is open, as its revision names it. */
  readonly openFilePath: string | null;
  readonly onOpenFile: (path: string | null) => void;
  readonly style: CSSProperties | undefined;
}) {
  const { environmentId, cwd, expanded, openFilePath, onOpenFile, git } = props;
  const gt = useGT();
  const detailsOf = useRevisionDetails();
  const listRef = useRef<LegendListRef>(null);
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);
  // Stays on screen while a longer list loads.
  const [previous, setPrevious] = useState(EMPTY_LOG);
  const [openRevision, setOpenRevision] = useState<string | null>(null);
  const logResult = useEnvironmentQuery(
    expanded
      ? revisionedQuery(
          workingCopyEnvironment.log({ environmentId, input: { cwd, limit } }),
          props.workspaceRevision,
        )
      : null,
  );
  const files = useEnvironmentQuery(
    expanded && openRevision !== null
      ? workingCopyEnvironment.revisionFiles({
          environmentId,
          input: { cwd, revision: openRevision },
        })
      : null,
  );
  const log = logResult.data ?? previous;
  const openFile = files.data?.files.find((file) => file.path === openFilePath) ?? null;

  const openRows = (graph: RevisionGraphRow): ReadonlyArray<Row> => {
    const { revision } = graph;
    if (revision.id !== openRevision) return [];
    const message = (key: string, text: string): Row => ({ key, kind: "message", graph, text });
    const shown = files.data?.files.length ?? 0;
    const total = files.data?.totalFiles ?? 0;
    return [
      message("details", detailsOf(revision)),
      ...(revision.message.includes("\n") ? [message("message", revision.message)] : []),
      ...(files.error === null ? [] : [message("files-error", files.error)]),
      ...(files.data === null && files.error === null
        ? [{ key: "files-loading", kind: "loading" as const, graph }]
        : []),
      ...(files.data?.files ?? []).map((file): Row => ({
        key: `file:${file.path}`,
        kind: "file",
        graph,
        file,
      })),
      ...(total > shown
        ? [message("files-more", gt`Showing the first ${{ shown }} of ${{ total }} changes.`)]
        : []),
    ];
  };
  const rows: ReadonlyArray<Row> = [
    ...layOutRevisions(log, { linear: git === null }).flatMap((graph): ReadonlyArray<Row> => [
      { key: `revision:${graph.revision.id}`, kind: "revision", graph },
      ...openRows(graph),
    ]),
    ...(log.hasMore ? [{ key: "more", kind: "more" as const }] : []),
  ];
  const current = rows.findIndex(
    (row) =>
      row.kind === "revision" && row.graph.revision.refs.some((ref) => ref.kind === "current"),
  );

  const renderRow = (row: Row) => {
    switch (row.kind) {
      case "revision": {
        const { id } = row.graph.revision;
        return (
          <RevisionRow
            row={row.graph}
            selected={id === openRevision}
            onSelect={() => {
              onOpenFile(null);
              setOpenRevision(id === openRevision ? null : id);
            }}
          />
        );
      }
      case "file": {
        const isOpen = row.file.path === openFilePath;
        return (
          <div className="flex items-center ps-2">
            <PassingLanes row={row.graph} />
            <RevisionFileRow
              file={row.file}
              selected={isOpen}
              onSelect={() => onOpenFile(isOpen ? null : row.file.path)}
            />
          </div>
        );
      }
      case "message":
        return (
          <div className="flex ps-2">
            <PassingLanes row={row.graph} />
            <p
              className="min-w-0 flex-1 whitespace-pre-wrap px-2 py-1 text-muted-foreground text-xs wrap-anywhere"
              dir={textDirection(row.text)}
            >
              {row.text}
            </p>
          </div>
        );
      case "loading":
        return (
          <div className="flex h-7 items-center gap-2 ps-2">
            <PassingLanes row={row.graph} />
            <Spinner size="sm" aria-label={gt`Loading changed files`} />
          </div>
        );
      case "more":
        return (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setPrevious(log);
              setLimit(limit + HISTORY_PAGE_SIZE);
            }}
          >
            <T>Show more</T>
          </Button>
        );
    }
  };

  return (
    <section
      aria-label={gt`Graph`}
      className={cn("flex min-h-0 flex-col", expanded ? "flex-1" : "shrink-0")}
      style={props.style}
    >
      <SectionHeader title={gt`Graph`} expanded={expanded} onToggle={props.onToggle}>
        <span className="flex-1" />
        {expanded ? (
          <>
            <IconAction
              label={gt`Go to your revision`}
              disabled={current === -1}
              onClick={() =>
                void listRef.current?.scrollToIndex({ index: current, viewPosition: 0.5 })
              }
            >
              <LocateFixedIcon />
            </IconAction>
            {git === null ? null : (
              <>
                <IconAction
                  label={gt`Fetch`}
                  disabled={!git.hasRemote || git.running !== null}
                  onClick={() => void git.fetch().then(logResult.refresh)}
                >
                  {git.running === "fetch" ? <Spinner size="sm" /> : <ArrowDownToDotIcon />}
                </IconAction>
                <IconAction
                  label={git.behind ? gt`Pull (${{ count: git.behind }})` : gt`Pull`}
                  disabled={!git.isAllowed || git.behind === null || git.running !== null}
                  onClick={() => void git.pull()}
                >
                  {git.running === "pull" ? <Spinner size="sm" /> : <ArrowDownToLineIcon />}
                </IconAction>
                <IconAction
                  label={git.ahead ? gt`Push (${{ count: git.ahead }})` : gt`Push`}
                  disabled={!git.isAllowed || !git.hasRemote || git.running !== null}
                  onClick={() => void git.push()}
                >
                  {git.running === "push" ? <Spinner size="sm" /> : <ArrowUpFromLineIcon />}
                </IconAction>
              </>
            )}
            <IconAction
              label={gt`Refresh`}
              onClick={logResult.refresh}
              disabled={logResult.isPending}
            >
              <RefreshIcon refreshing={logResult.isPending} />
            </IconAction>
          </>
        ) : null}
      </SectionHeader>
      {expanded ? (
        <>
          {logResult.error === null ? null : (
            <p role="alert" className="shrink-0 px-3 py-2 text-destructive-foreground text-xs">
              {logResult.error}
            </p>
          )}
          {rows.length === 0 && logResult.isPending ? (
            <div className="flex flex-1 items-center justify-center">
              <Spinner aria-label={gt`Loading graph`} />
            </div>
          ) : (
            <div className={cn("min-h-0 flex-1", openFile && "max-h-2/5")}>
              <LegendList<Row>
                ref={listRef}
                className="h-full p-1.5"
                aria-label={gt`Revisions`}
                data={rows}
                keyExtractor={(row) => row.key}
                extraData={[openFilePath, openRevision]}
                estimatedItemSize={28}
                drawDistance={480}
                renderItem={({ item }) => renderRow(item)}
              />
            </div>
          )}
          {openFile !== null && openRevision !== null ? (
            <RevisionFileDiff
              key={`${openRevision}:${openFile.path}`}
              target={{ environmentId, cwd, path: null }}
              revision={openRevision}
              file={openFile}
              onClose={() => onOpenFile(null)}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
