import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isCommittable,
  isCommittedByDefault,
  workingCopyChangesRevision,
  workingCopyLocationLabel,
} from "@t3tools/client-runtime/state/working-copy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { withoutConflictLeftovers, type WorkingCopyEntry } from "@t3tools/contracts/workingCopy";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  CloudDownloadIcon,
  FileDiffIcon,
  FolderTreeIcon,
  GitCommitIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useDiffPanelSessionStore } from "~/diffPanelStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { useDiffTotalFormat } from "../chat/DiffStatLabel";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { cn } from "~/lib/utils";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { useWorkingCopyCommit, useWorkingCopyUpdate } from "./useWorkingCopyCommands";
import { WorkingCopyCommitDialog } from "./WorkingCopyCommitDialog";
import { useWorkingCopyDraft } from "./workingCopyPanelStore";

interface WorkingCopyTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

const useWorkingCopyStatus = ({ environmentId, cwd }: WorkingCopyTarget) =>
  useEnvironmentQuery(workingCopyEnvironment.status({ environmentId, input: { cwd } }));

/** Which version control owns a folder that Git does not. Pass null for a Git folder. */
export function useFolderProvider(environmentId: EnvironmentId | null, cwd: string | null) {
  const query = useEnvironmentQuery(
    environmentId === null || cwd === null
      ? null
      : workingCopyEnvironment.provider({ environmentId, input: { cwd } }),
  );
  return {
    isSvn: query.data?.provider === "svn",
    /** Until this settles, nothing may offer to turn the folder into a Git repository. */
    isLoading:
      environmentId !== null && cwd !== null && query.data === null && query.error === null,
  };
}

/** Stands where a Git folder names its branch. */
export function WorkingCopyLocationRow(props: WorkingCopyTarget) {
  const gt = useGT();
  const workingCopy = useWorkingCopyStatus(props).data?.workingCopy ?? null;
  if (workingCopy === null) return null;
  const { revision } = workingCopy;
  const location = workingCopyLocationLabel(workingCopy.location);
  return (
    <SharedTooltipTrigger
      side="left"
      sideOffset={16}
      render={
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="row"
          role="group"
          aria-label={gt`SVN location: ${{ location }}, r${{ revision }}`}
          className="cursor-default [&:active:not([aria-haspopup])]:scale-100"
          render={<div tabIndex={0} />}
        />
      }
      label={<bdi dir="ltr">{`${location} r${revision}`}</bdi>}
    >
      <FolderTreeIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span dir="ltr" className="min-w-0 truncate">
          {location}
        </span>
        <span className="ml-auto shrink-0 ps-2 font-normal text-muted-foreground tabular-nums">
          r{revision}
        </span>
      </span>
    </SharedTooltipTrigger>
  );
}

/** What Git actions and the Changes row are to a Git folder. */
export function WorkingCopyActionsControl(
  props: WorkingCopyTarget & {
    readonly name: string;
    readonly compact: boolean;
    readonly showActions: boolean;
    readonly showChanges: boolean;
    /** What the Changes row compares; null compares with the last update, as on trunk. */
    readonly comparison: { readonly branch: string; readonly baseRef: string | null } | null;
    readonly workspaceMutationId: string | null;
    readonly onOpenChanges: (() => void) | undefined;
  },
) {
  const { environmentId, cwd, comparison } = props;
  const gt = useGT();
  const formatTotal = useDiffTotalFormat();
  const anchorRef = useRef<HTMLDivElement>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const status = useWorkingCopyStatus(props);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const lineCounts = useEnvironmentQuery(
    canReadFiles && (props.showChanges || isDialogOpen)
      ? workingCopyEnvironment.lineCounts({ environmentId, input: { cwd } })
      : null,
  );
  const ignoreWhitespaceSetting = useClientSettings((settings) => settings.diffIgnoreWhitespace);
  const ignoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? ignoreWhitespaceSetting;
  const changesRevision = workingCopyChangesRevision(comparison?.branch, lineCounts.data);
  // The Diff panel's own query, so the server is asked once for both.
  const branchPreview = useEnvironmentQuery(
    props.showChanges && comparison !== null && changesRevision !== undefined
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId,
            input: {
              cwd,
              ...(comparison.baseRef ? { baseRef: comparison.baseRef } : {}),
              ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          props.workspaceMutationId,
          { detail: changesRevision },
        )
      : null,
  );
  const draft = useWorkingCopyDraft(environmentId, cwd);
  const workingCopy = status.data?.workingCopy ?? null;
  const entries = withoutConflictLeftovers(workingCopy?.entries ?? []);
  const committable = entries.filter(isCommittable);
  const isIncluded = (entry: WorkingCopyEntry) =>
    draft.choices.get(entry.path) ?? isCommittedByDefault(entry);
  const update = useWorkingCopyUpdate({ environmentId, cwd });
  const commit = useWorkingCopyCommit({
    environmentId,
    cwd,
    paths: committable.filter(isIncluded).map((entry) => entry.path),
    message: draft.message,
    onCommitted: draft.clearCommit,
  });
  const running = update.running || commit.running;
  const hasChanges = committable.length > 0;

  if (workingCopy === null) {
    return status.error === null ? null : (
      <p role="alert" className="px-2.5 py-1.5 text-destructive text-xs wrap-anywhere">
        {status.error}
      </p>
    );
  }

  const known = new Set(entries.map((entry) => entry.path));
  const leftovers = new Set(
    workingCopy.entries.flatMap((entry) => (known.has(entry.path) ? [] : [entry.path])),
  );
  const counted = lineCounts.data?.files.filter((file) => !leftovers.has(file.path));
  const branchSource = branchPreview.data?.sources.find((source) => source.kind === "branch-range");
  const waitsForBranch =
    comparison !== null && branchPreview.data === null && branchPreview.error === null;
  const changed = waitsForBranch ? undefined : (branchSource?.files ?? counted);
  const additions = changed?.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = changed?.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  const label = commit.running
    ? gt`Committing...`
    : update.running
      ? gt`Updating...`
      : hasChanges
        ? gt`Commit`
        : gt`Update`;

  return (
    <>
      {props.showActions && (!props.compact || running) ? (
        <div
          role="group"
          aria-label={gt`SVN actions`}
          ref={anchorRef}
          className={cn("shrink-0", THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS)}
        >
          <ThreadDetailsControl
            variant="ghost"
            size="xs"
            part="primary"
            aria-busy={running}
            disabled={running || !(hasChanges ? commit.allowed : update.allowed)}
            onClick={() => (hasChanges ? setIsDialogOpen(true) : void update.update())}
          >
            {running ? (
              <Spinner size="md" tone="muted" aria-hidden />
            ) : hasChanges ? (
              <GitCommitIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            ) : (
              <CloudDownloadIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            )}
            <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{label}</span>
          </ThreadDetailsControl>
          {running ? null : (
            <>
              <span aria-hidden className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
              <Menu
                onOpenChange={(open) => {
                  if (open) status.refresh();
                }}
              >
                <SharedTooltipTrigger
                  render={
                    <MenuTrigger
                      render={
                        <ThreadDetailsControl
                          aria-label={gt`SVN action options`}
                          size="sm"
                          variant="ghost"
                          part="secondary"
                        />
                      }
                    />
                  }
                  label={gt`SVN action options`}
                >
                  <ChevronDownIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} aria-hidden />
                </SharedTooltipTrigger>
                <MenuPopup align="end" anchor={anchorRef} className="w-(--anchor-width)">
                  <MenuItem
                    disabled={!commit.allowed || !hasChanges}
                    onClick={() => setIsDialogOpen(true)}
                  >
                    <GitCommitIcon />
                    <MenuItemLabel>
                      <T context="verb">Commit</T>
                    </MenuItemLabel>
                  </MenuItem>
                  <MenuItem disabled={!update.allowed} onClick={() => void update.update()}>
                    <CloudDownloadIcon />
                    <MenuItemLabel>
                      <T context="button, get the newest revision from SVN">Update</T>
                    </MenuItemLabel>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </>
          )}
        </div>
      ) : null}
      {props.showChanges ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          part="row"
          title={
            (branchSource?.truncated ?? lineCounts.data?.truncated)
              ? gt`Some files are too large to count.`
              : undefined
          }
          disabled={!props.onOpenChanges}
          onClick={props.onOpenChanges}
        >
          <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="shrink-0">
              <T>Changes</T>
            </span>
            {waitsForBranch ? null : (
              <span dir="ltr" className="min-w-0 truncate font-normal text-muted-foreground">
                {branchSource?.baseRef ? gt`vs ${{ ref: branchSource.baseRef }}` : gt`Uncommitted`}
              </span>
            )}
            {changed === undefined ? (
              lineCounts.error !== null || !canReadFiles ? null : (
                <span className="ml-auto flex shrink-0 items-center gap-2 self-center ps-2">
                  <Skeleton shape="pill" className="h-3 w-5" />
                  <Skeleton shape="pill" className="h-3 w-5" />
                  <span className="sr-only">
                    <T>Loading totals</T>
                  </span>
                </span>
              )
            ) : (
              <span
                role="group"
                aria-label={gt`${{ additions }} additions, ${{ deletions }} deletions`}
                className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums"
              >
                <span
                  aria-hidden
                  className={additions ? "text-diff-addition-foreground" : "text-muted-foreground"}
                >
                  +{formatTotal(additions)}
                </span>
                <span
                  aria-hidden
                  className={deletions ? "text-diff-deletion-foreground" : "text-muted-foreground"}
                >
                  -{formatTotal(deletions)}
                </span>
              </span>
            )}
          </span>
        </ThreadDetailsControl>
      ) : null}
      {isDialogOpen ? (
        <WorkingCopyCommitDialog
          name={props.name}
          location={workingCopy.location}
          entries={committable}
          lineCounts={new Map(counted?.map((file) => [file.path, file]))}
          isIncluded={isIncluded}
          include={draft.include}
          message={draft.message}
          onMessageChange={draft.setMessage}
          canCommit={commit.canCommit}
          onCommit={() => {
            setIsDialogOpen(false);
            void commit.commit();
          }}
          onClose={() => setIsDialogOpen(false)}
        />
      ) : null}
    </>
  );
}
