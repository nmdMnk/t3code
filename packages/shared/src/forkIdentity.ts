/**
 * The fork shares the official app's T3 home, port, URL scheme and background service on purpose.
 * `FORK_ID` names data on disk and in the OS. Never change it: installs would lose their state.
 */
export const FORK_ID = "vcsdesk";
export const FORK_APP_ID = `io.github.nmdmnk.${FORK_ID}`;
export const FORK_REPOSITORY = "nmdMnk/t3code";

export const FORK_BASE_NAME = "T3 Code";
export const FORK_STAGE_LABEL = "Unofficial";
export const FORK_DISPLAY_NAME = `${FORK_BASE_NAME} (${FORK_STAGE_LABEL})`;

/** The default ingest host belongs to T3 Tools; this fork's usage is not theirs to receive. */
export function disableOfficialTelemetry(env: Record<string, string | undefined>): void {
  env.T3CODE_TELEMETRY_ENABLED = "false";
}
