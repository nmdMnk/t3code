import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import type { WorkingCopyEntry } from "@t3tools/contracts/workingCopy";
import { useGT } from "gt-react";

import { readLocalApi } from "~/localApi";
import type { WorkingCopyEntryActions } from "./useWorkingCopyEntryActions";

const CHANGELIST = "changelist:";

/** The menu of a row: a file, a folder with what changed in it, or a whole group. */
export function useWorkingCopyEntryMenu(props: {
  readonly actions: WorkingCopyEntryActions;
  readonly changelists: ReadonlyArray<string>;
  readonly onNewChangelist: (files: ReadonlyArray<WorkingCopyEntry>) => void;
  readonly onShowHistory: (path: string) => void;
}) {
  const { actions } = props;
  const gt = useGT();
  return async (
    /** The row's own change. Null for a group and for a folder that did not change itself. */
    entry: WorkingCopyEntry | null,
    /** Every change the row stands for. */
    entries: ReadonlyArray<WorkingCopyEntry>,
    position: { readonly x: number; readonly y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const disabled = !actions.canChange;
    // svn keeps neither folders nor files it does not know in a changelist.
    const files = entries.filter((file) => file.kind === "file" && file.status !== "unversioned");
    const listed = files.filter((file) => file.changelist !== null);
    const isNew = entry?.status === "added" || entry?.status === "unversioned";
    const items: ContextMenuItem[] = [];
    if (actions.isGit) {
      const staged = entries.filter((file) => file.staged);
      const changed = entries.filter((file) => !file.staged && file.status !== "conflicted");
      if (staged.length > 0) items.push({ id: "unstage", label: gt`Unstage changes`, disabled });
      if (changed.length > 0) {
        items.push(
          { id: "stage", label: gt`Stage changes`, disabled },
          { id: "discard", label: gt`Discard changes`, disabled },
        );
      }
      if (entry && !isNew && !entry.path.startsWith("../")) {
        items.push({ id: "history", label: gt`Show history` });
      }
      if (items.length === 0) return;
      switch (await api.contextMenu.show(items, position, source)) {
        case "unstage":
          return actions.setStaged(staged, false);
        case "stage":
          return actions.setStaged(changed, true);
        case "discard":
          return actions.discard(changed);
        case "history":
          return entry === null ? undefined : props.onShowHistory(entry.path);
      }
      return;
    }
    if (entry?.status === "unversioned") {
      items.push({ id: "add", label: gt`Add to SVN`, disabled });
    } else if (entry) {
      if (entry.status !== "unchanged") {
        items.push({ id: "revert", label: gt`Revert changes`, disabled });
      }
      if (entry.locked) items.push({ id: "unlock", label: gt`Unlock`, disabled });
      else if (entry.kind === "file" && !isNew) {
        items.push({ id: "lock", label: gt`Lock`, disabled });
      }
    }
    if (files.length > 0) {
      items.push({
        id: "changelist",
        label: gt`Changelist`,
        disabled,
        children: [
          ...props.changelists.map((name) => ({
            id: `${CHANGELIST}${name}`,
            label: name,
            checked: files.every((file) => file.changelist === name),
          })),
          { id: "new-changelist", label: gt`New changelist...` },
          ...(listed.length === 0
            ? []
            : [{ id: "leave-changelist", label: gt`Remove from changelist` }]),
        ],
      });
    }
    if (entry && !isNew) items.push({ id: "history", label: gt`Show history` });
    if (items.length === 0) return;
    const clicked = await api.contextMenu.show(items, position, source);
    if (clicked === null) return;
    if (clicked.startsWith(CHANGELIST)) {
      const name = clicked.slice(CHANGELIST.length);
      const moving = files.filter((file) => file.changelist !== name);
      if (moving.length > 0) await actions.setChangelist(moving, name);
      return;
    }
    if (clicked === "new-changelist") return props.onNewChangelist(files);
    if (clicked === "leave-changelist") return actions.setChangelist(listed, null);
    if (entry === null) return;
    switch (clicked) {
      case "add":
        return actions.add([entry]);
      case "revert":
        return actions.revert([entry]);
      case "lock":
        return actions.lock(entry);
      case "unlock":
        return actions.unlock(entry);
      case "history":
        return props.onShowHistory(entry.path);
    }
  };
}
