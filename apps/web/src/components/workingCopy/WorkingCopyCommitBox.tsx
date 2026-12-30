import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, CloudDownloadIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { IconAction } from "./IconAction";
import {
  type GitCommitChoice,
  useWorkingCopyCommit,
  useWorkingCopyUpdate,
} from "./useWorkingCopyCommands";

export function WorkingCopyUpdateButton(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}) {
  const gt = useGT();
  const { allowed, running, update } = useWorkingCopyUpdate(props);
  return (
    <IconAction
      label={gt({ context: "button, get the newest revision from SVN" })`Update`}
      disabled={!allowed || running}
      onClick={() => void update()}
    >
      {running ? <Spinner size="sm" /> : <CloudDownloadIcon />}
    </IconAction>
  );
}

/** The message and the button that commits the ticked files. */
export function WorkingCopyCommitBox(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly paths: ReadonlyArray<string>;
  readonly git: GitCommitChoice | null;
  /** Offered beside Commit; null where a commit already reaches the server, as with SVN. */
  readonly onPush: (() => void) | null;
  /** Null unless a merge waits for its commit. */
  readonly onAbortMerge: (() => void) | null;
  readonly message: string;
  readonly onMessageChange: (message: string) => void;
  readonly onCommitted: () => void;
}) {
  const { paths, message, git, onPush, onAbortMerge } = props;
  const count = git?.count ?? paths.length;
  const gt = useGT();
  const { running, canCommit, canAmend, commit } = useWorkingCopyCommit(props);

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-border/60 p-2">
      <Textarea
        value={message}
        rows={1}
        size="sm"
        disabled={running}
        aria-label={gt`Commit message (optional)`}
        placeholder={gt`Message (Ctrl+Enter to commit, empty to auto-generate)`}
        onChange={(event) => props.onMessageChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
          event.preventDefault();
          if (canCommit) void commit();
        }}
      />
      <div className="flex gap-px">
        <Button size="sm" className="flex-1" disabled={!canCommit} onClick={() => void commit()}>
          {running ? <Spinner size="sm" /> : <CheckIcon />}
          <T context="verb">Commit</T>
          {count === 0 ? null : <span className="tabular-nums">({count})</span>}
        </Button>
        {git === null ? null : (
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" aria-label={gt`More commit actions`} disabled={running} />
              }
            >
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!canCommit} onClick={() => void commit()}>
                <T context="verb">Commit</T>
              </MenuItem>
              <MenuItem disabled={!canAmend} onClick={() => void commit({ amend: true })}>
                <T>Commit (Amend)</T>
              </MenuItem>
              {onPush === null ? null : (
                <MenuItem
                  disabled={!canCommit}
                  onClick={() =>
                    void commit().then((created) => {
                      if (created) onPush();
                    })
                  }
                >
                  <T>Commit & push</T>
                </MenuItem>
              )}
              {onAbortMerge === null ? null : (
                <>
                  <MenuSeparator />
                  <MenuItem onClick={onAbortMerge}>
                    <T>Abort merge...</T>
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        )}
      </div>
    </div>
  );
}
