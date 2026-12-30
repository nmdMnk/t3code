import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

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
}

const useWorkingCopyPanelStore = create<WorkingCopyPanelState>()(() => ({ drafts: {} }));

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
