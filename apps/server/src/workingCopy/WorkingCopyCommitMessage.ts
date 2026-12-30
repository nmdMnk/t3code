import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { formatCommitMessage, limitContext, sanitizeCommitMessage } from "../git/GitManager.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";

/** Writes a commit message with the model and style chosen for Git commits. */
export const makeCommitMessageGenerator = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;

  const readInstructions = Effect.fn("WorkingCopyCommitMessage.readInstructions")(
    function* (cwd: string, name: string) {
      const file = path.join(cwd, name);
      const info = yield* fileSystem.stat(file);
      if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) return "";
      return (yield* fileSystem.readFileString(file)).trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  return Effect.fn("WorkingCopyCommitMessage.generate")(function* (input: {
    readonly cwd: string;
    readonly location: string;
    readonly summary: string;
    readonly patch: string;
    readonly recentSubjects: Effect.Effect<ReadonlyArray<string>>;
  }) {
    const { cwd } = input;
    const projectId = yield* projects.findActiveByWorkspaceRoot(cwd).pipe(
      Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
      Effect.orElseSucceed(() => null),
    );
    const { settings } = resolveProjectSettings(yield* serverSettings.getSettings, projectId);
    const providers = yield* providerRegistry.getProviders;
    const modelSelection =
      settings.sourceControlWriterModelSelection === null
        ? settings.textGenerationModelSelection
        : ServerSettings.resolveSourceControlWriterModelSelection(settings, providers, projectId);
    const style = settings.sourceControlWritingStyle;

    const repositoryPolicy = Effect.gen(function* () {
      const subjects = yield* input.recentSubjects;
      const agents = yield* readInstructions(cwd, "AGENTS.md");
      const isClaude = providers.some(
        (provider) =>
          provider.instanceId === modelSelection.instanceId && provider.driver === "claudeAgent",
      );
      const claude = isClaude ? yield* readInstructions(cwd, "CLAUDE.md") : "";
      const instructions = [
        repositoryConventionsTextGenerationPolicy.commitInstructions,
        ...(subjects.length > 0
          ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
          : []),
        ...(agents ? [`Local AGENTS.md:\n${agents}`] : []),
        ...(claude && claude !== agents ? [`Local CLAUDE.md:\n${claude}`] : []),
      ];
      return {
        ...repositoryConventionsTextGenerationPolicy,
        commitInstructions: instructions.join("\n\n"),
      };
    });
    const policy =
      style.mode === "conventional_commits"
        ? conventionalCommitsTextGenerationPolicy
        : style.mode === "custom"
          ? customTextGenerationPolicy(
              style.customInstructions ? { commitInstructions: style.customInstructions } : {},
            )
          : yield* repositoryPolicy;

    const generated = sanitizeCommitMessage(
      yield* textGeneration.generateCommitMessage({
        cwd,
        branch: input.location,
        stagedSummary: limitContext(input.summary, 8_000),
        stagedPatch: limitContext(input.patch, 50_000),
        policy,
        modelSelection,
        projectId,
      }),
      policy.kind === "conventional_commits",
    );
    return {
      subject: generated.subject,
      message: formatCommitMessage(generated.subject, generated.body),
    };
  });
});
