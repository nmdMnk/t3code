import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useRef, type KeyboardEvent, type ReactNode } from "react";

import { isPressMove } from "~/lib/pressPointer";
import { cn } from "~/lib/utils";

/** The title of one half of the panel, which opens and closes it. */
export function SectionHeader(props: {
  readonly title: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 pr-1.5 pl-3 text-xs">
      <button
        type="button"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        className="flex h-full shrink-0 cursor-pointer items-center gap-1.5 rounded-sm font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", !props.expanded && "-rotate-90")}
        />
        {props.title}
      </button>
      {props.children}
    </div>
  );
}

export const DEFAULT_GRAPH_SHARE = 0.4;
const MIN_SHARE = 0.15;
const KEYBOARD_STEP = 0.05;

/** The line between the two halves, which share the height of its parent. */
export function SectionResizer(props: {
  readonly graphShare: number;
  readonly onResize: (graphShare: number) => void;
}) {
  const { graphShare, onResize } = props;
  const gt = useGT();
  const drag = useRef<{ pointerId: number; pointerType: string } | null>(null);
  const resize = (share: number) => onResize(Math.max(MIN_SHARE, Math.min(1 - MIN_SHARE, share)));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp") resize(graphShare + KEYBOARD_STEP);
    else if (event.key === "ArrowDown") resize(graphShare - KEYBOARD_STEP);
    else return;
    event.preventDefault();
  };
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={gt`Resize graph`}
      aria-valuemin={MIN_SHARE * 100}
      aria-valuemax={(1 - MIN_SHARE) * 100}
      aria-valuenow={Math.round(graphShare * 100)}
      tabIndex={0}
      className="relative z-10 -mb-1.5 h-1.5 shrink-0 cursor-row-resize touch-none border-t border-border/60 outline-none select-none hover:bg-accent focus-visible:bg-ring"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, pointerType: event.pointerType };
      }}
      onPointerMove={(event) => {
        const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
        if (!drag.current || !bounds || !isPressMove(drag.current, event)) return;
        resize((bounds.bottom - event.clientY) / bounds.height);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null;
      }}
      onDoubleClick={() => onResize(DEFAULT_GRAPH_SHARE)}
      onKeyDown={onKeyDown}
    />
  );
}
