/**
 * The attempts of a `host.exec` step whose answer was lost, on the step's own output (`lostAnswers`). Nobody knows what those
 * commands did, so a step that is allowed to run again (`retryLost`) says which attempts they were, when and why.
 */

type Output = Record<string, unknown>;

/** `silent`: the agent stopped answering while the command ran. `no-result`: nothing came before the step's deadline. */
export type LostReason = "silent" | "no-result";

export interface LostAnswer {
  /** The attempt as a person counts it: the first is 1. */
  attempt: number;
  at: string;
  reason: LostReason;
}

/** The most kept, the newest ones: as many as a node's `retry` may ask for. A person's retries count too. */
export const LOST_ANSWERS_KEPT = 10;

/** The lost attempts as they stand on `output`, to be carried onto what replaces it. Nothing when there are none. */
export function keptLost(output: Output | null | undefined): { lostAnswers?: unknown[] } {
  return Array.isArray(output?.lostAnswers) && output.lostAnswers.length > 0 ? { lostAnswers: output.lostAnswers } : {};
}

/** The same with one more. */
export function lostOutput(output: Output | null | undefined, lost: LostAnswer): { lostAnswers: unknown[] } {
  return { lostAnswers: [...(keptLost(output).lostAnswers ?? []), lost].slice(-LOST_ANSWERS_KEPT) };
}
