import type { AiCliInstallStateRow } from "./ai-cli-install.entity";

/** After the first, second, third and fourth try that failed. After the fifth only another version or a person tries again. */
export const AI_CLI_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
export const AI_CLI_TRIES = AI_CLI_RETRY_MS.length + 1;

/** Another try would end the same way: the file is not the pinned one, or the host lacks what it takes. An agent that is too old is asked again once it is a newer one. */
const FINAL = new Set(["AI_CLI_DIGEST", "AI_CLI_PLATFORM", "AGENT_UPDATE_REQUIRED"]);

/** When a failed install is tried again by itself, in ms by the server's clock; null when it is not. */
export function nextTryAt({ wantedRevision, state, code, tries, changedAt }: AiCliInstallStateRow): number | null {
  if (wantedRevision === null || state !== "failed" || (code !== null && FINAL.has(code)) || tries < 1 || tries >= AI_CLI_TRIES) return null;
  return new Date(changedAt).getTime() + AI_CLI_RETRY_MS[tries - 1]!;
}
