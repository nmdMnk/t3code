import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkingCopyStash, WorkingCopyStashActionInput } from "@t3tools/contracts/workingCopy";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { workingCopyEnvironment } from "~/state/workingCopy";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { reportWorkingCopyFailure } from "./workingCopyToast";

type OnStashAction = (
  stash: WorkingCopyStash,
  action: WorkingCopyStashActionInput["action"],
) => void;

/** Git's stashes: the changes put aside, and the ways to put more there and get them back. */
export function WorkingCopyStashMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly hasChanges: boolean;
  readonly hasStaged: boolean;
  /** Names the stash. */
  readonly message: string;
  readonly onStashed: () => void;
  readonly onShow: (stash: WorkingCopyStash) => void;
}) {
  const { environmentId, cwd, message } = props;
  const gt = useGT();
  const m = useMessages();
  const [running, setRunning] = useState(false);
  const runCreate = useAtomCommand(workingCopyEnvironment.createStash, { reportFailure: false });
  const runAction = useAtomCommand(workingCopyEnvironment.stashAction, { reportFailure: false });
  const allowed = useAtomValue(workingCopyEnvironment.createStash.permissionAtom(environmentId));

  const create = async (staged: boolean) => {
    setRunning(true);
    const result = await runCreate({ environmentId, input: { cwd, staged, message } });
    setRunning(false);
    if (reportWorkingCopyFailure(result, gt`Stash failed`, m)) return;
    props.onStashed();
    toastManager.add({ type: "success", title: gt`Changes stashed` });
  };

  const stashAction = async (
    stash: WorkingCopyStash,
    action: WorkingCopyStashActionInput["action"],
  ) => {
    if (action === "drop") {
      const confirmed = await requestConfirmDialog(
        [
          gt`Drop the stash "${{ message: stash.message }}"?`,
          gt`The changes in it are lost for good.`,
        ].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    setRunning(true);
    const result = await runAction({ environmentId, input: { cwd, id: stash.id, action } });
    setRunning(false);
    const failure =
      action === "drop" ? gt`Could not drop the stash` : gt`Could not apply the stash`;
    if (reportWorkingCopyFailure(result, failure, m)) return;
    if (result.value.conflicts > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Stash applied with conflicts`,
        description: gt`Resolve them under Merge changes. The stash is kept until you drop it.`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: action === "drop" ? gt`Stash dropped` : gt`Stash applied`,
    });
  };

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              disabled={!allowed || running}
              render={<Button size="icon-xs" variant="ghost" aria-label={gt`More actions`} />}
            />
          }
        >
          {running ? <Spinner size="sm" /> : <EllipsisIcon />}
        </TooltipTrigger>
        <TooltipPopup>
          <T>More actions</T>
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="end">
        <MenuItem disabled={!props.hasChanges} onClick={() => void create(false)}>
          <T>Stash all changes</T>
        </MenuItem>
        <MenuItem disabled={!props.hasStaged} onClick={() => void create(true)}>
          <T>Stash staged changes</T>
        </MenuItem>
        <MenuSeparator />
        <StashList
          environmentId={environmentId}
          cwd={cwd}
          onShow={props.onShow}
          onAction={(stash, action) => void stashAction(stash, action)}
        />
      </MenuPopup>
    </Menu>
  );
}

/** Mounted with the open menu, so that a closed one reads nothing. */
function StashList(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly onShow: (stash: WorkingCopyStash) => void;
  readonly onAction: OnStashAction;
}) {
  const { environmentId, cwd, onShow, onAction } = props;
  const gt = useGT();
  const m = useMessages();
  const { data, error } = useEnvironmentQuery(
    workingCopyEnvironment.stashes({ environmentId, input: { cwd } }),
  );
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <T>Stashes</T>
      </MenuGroupLabel>
      {data === null || data.stashes.length === 0 ? (
        <MenuItem disabled>
          {error ?? (data === null ? gt`Loading stashes` : gt`No stashes`)}
        </MenuItem>
      ) : (
        data.stashes.map((stash) => (
          <MenuSub key={stash.id}>
            <MenuSubTrigger>
              <MenuItemLabel className="max-w-56" dir={textDirection(stash.message)}>
                {stash.message}
              </MenuItemLabel>
              <MenuItemDetail>{formatRelativeTimeLabel(stash.date, m)}</MenuItemDetail>
            </MenuSubTrigger>
            <MenuSubPopup>
              <MenuGroup>
                {stash.branch === "" ? null : (
                  <MenuGroupLabel>
                    {gt({
                      context: "the branch a stash was made on",
                    })`On ${{ branch: stash.branch }}`}
                  </MenuGroupLabel>
                )}
                <MenuItem onClick={() => onShow(stash)}>
                  <T>View changes</T>
                </MenuItem>
                <MenuItem onClick={() => onAction(stash, "apply")}>
                  <T context="verb, bring back stashed changes and keep the stash">Apply</T>
                </MenuItem>
                <MenuItem onClick={() => onAction(stash, "pop")}>
                  <T context="verb, bring back stashed changes and drop the stash">Pop</T>
                </MenuItem>
                <MenuItem onClick={() => onAction(stash, "drop")}>
                  <T context="verb, delete the stash">Drop...</T>
                </MenuItem>
              </MenuGroup>
            </MenuSubPopup>
          </MenuSub>
        ))
      )}
    </MenuGroup>
  );
}
