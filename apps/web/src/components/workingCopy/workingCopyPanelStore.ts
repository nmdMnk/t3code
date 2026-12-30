import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";
import { DEFAULT_GRAPH_SHARE } from "./WorkingCopySection";

/** What the user set up for one working copy. It outlives the panel, which closes with its tab. */
interface WorkingCopyDraft {
  readonly message: string;
  /** The ticks that differ from what a commit takes by default. */
  readonly choices: ReadonlyMap<string, boolean>;
  /** Keys of the closed groups and folders. */
  readonly collapsed: ReadonlySet<string>;
}

const EMPTY_DRAFT: WorkingCopyDraft = { message: "", choices: new Map(), collapsed: new Set() };

interface WorkingCopyPanelState {
  readonly drafts: Readonly<Record<string, WorkingCopyDraft>>;
  readonly treeView: boolean;
  readonly changesOpen: boolean;
  readonly graphOpen: boolean;
  /** The graph's part of the height when both halves are open. */
  readonly graphShare: number;
}

const useWorkingCopyPanelStore = create<WorkingCopyPanelState>()(
  persist<WorkingCopyPanelState, [], [], Omit<WorkingCopyPanelState, "drafts">>(
    () => ({
      drafts: {},
      treeView: false,
      changesOpen: true,
      graphOpen: true,
      graphShare: DEFAULT_GRAPH_SHARE,
    }),
    {
      name: "t3code:working-copy-panel:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({ treeView, changesOpen, graphOpen, graphShare }) => ({
        treeView,
        changesOpen,
        graphOpen,
        graphShare,
      }),
    },
  ),
);

export function useWorkingCopyDraft(environmentId: EnvironmentId, cwd: string) {
  const key = JSON.stringify([environmentId, cwd]);
  const draft = useWorkingCopyPanelStore((state) => state.drafts[key]) ?? EMPTY_DRAFT;
  const change = (update: (current: WorkingCopyDraft) => Partial<WorkingCopyDraft>) =>
    useWorkingCopyPanelStore.setState(({ drafts }) => {
      const current = drafts[key] ?? EMPTY_DRAFT;
      return { drafts: { ...drafts, [key]: { ...current, ...update(current) } } };
    });
  return {
    ...draft,
    setMessage: (message: string) => change(() => ({ message })),
    include: (paths: ReadonlyArray<string>, included: boolean) =>
      change(({ choices }) => ({
        choices: new Map([...choices, ...paths.map((path) => [path, included] as const)]),
      })),
    toggleCollapsed: (rowKey: string) =>
      change(({ collapsed }) => {
        const next = new Set(collapsed);
        if (!next.delete(rowKey)) next.add(rowKey);
        return { collapsed: next };
      }),
    clearCommit: () => change(() => ({ message: "", choices: EMPTY_DRAFT.choices })),
  };
}

const setPanelView = (view: Partial<Omit<WorkingCopyPanelState, "drafts">>) =>
  useWorkingCopyPanelStore.setState(view);

export function useWorkingCopyPanelView() {
  const treeView = useWorkingCopyPanelStore((state) => state.treeView);
  const changesOpen = useWorkingCopyPanelStore((state) => state.changesOpen);
  const graphOpen = useWorkingCopyPanelStore((state) => state.graphOpen);
  const graphShare = useWorkingCopyPanelStore((state) => state.graphShare);
  return { treeView, changesOpen, graphOpen, graphShare, set: setPanelView };
}
