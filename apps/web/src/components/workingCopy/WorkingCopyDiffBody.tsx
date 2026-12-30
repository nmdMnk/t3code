import { FileDiff } from "@pierre/diffs/react";
import type { WorkingCopyFileDiffResult } from "@t3tools/contracts/workingCopy";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { getRenderablePatch, resolveFileDiffPath, useDiffThemeName } from "~/lib/diffRendering";
import diffThemeCss from "~/lib/diffTheme.css?inline";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { Spinner } from "../ui/spinner";

function PatchView({ patch }: { readonly patch: string }) {
  const m = useMessages();
  const appearance = useRenderedAppearance();
  const theme = useDiffThemeName(appearance);
  const renderable = getRenderablePatch(patch, "working-copy", undefined, m);
  if (renderable === null) return null;
  if (renderable.kind === "raw") {
    return <pre className="overflow-x-auto p-3 text-xs">{renderable.text}</pre>;
  }
  return (
    <DiffWorkerPoolProvider>
      {renderable.files.map((fileDiff) => (
        <FileDiff
          key={resolveFileDiffPath(fileDiff)}
          fileDiff={fileDiff}
          options={{
            collapsed: false,
            diffStyle: "unified",
            disableFileHeader: true,
            theme,
            themeType: appearance,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: diffThemeCss,
          }}
        />
      ))}
    </DiffWorkerPoolProvider>
  );
}

/** One file's diff, or why there is none to show. */
export function WorkingCopyDiffBody(props: {
  readonly diff: WorkingCopyFileDiffResult | null;
  readonly error: string | null;
  /** Shown when the diff has no text. */
  readonly note: ReactNode;
}) {
  const { diff, error } = props;
  const gt = useGT();
  if (diff === null) {
    return error === null ? (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Spinner aria-label={gt`Loading diff`} />
      </div>
    ) : (
      <p role="alert" className="p-3 text-destructive-foreground text-xs">
        {error}
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {diff.content === "text" ? (
        <PatchView patch={diff.patch} />
      ) : (
        <p className="p-3 text-muted-foreground text-xs">{props.note}</p>
      )}
      {diff.truncated && diff.content === "text" ? (
        <p className="p-3 text-muted-foreground text-xs">
          {gt`This diff is too long, so only its first part is shown.`}
        </p>
      ) : null}
      {diff.properties === null ? null : (
        <div className="p-3 text-xs">
          <h3 className="font-medium">{gt`SVN properties`}</h3>
          <pre className="mt-1 whitespace-pre-wrap text-muted-foreground">{diff.properties}</pre>
        </div>
      )}
    </div>
  );
}
