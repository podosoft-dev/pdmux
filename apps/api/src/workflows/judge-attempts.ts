import { cutText } from "@pdmux/core";

/**
 * The earlier attempts of an `agent.judge` step, on the step's own output. A retry starts the step over, and without these
 * nobody could say afterwards what the attempt before had answered, why that was not used, or what it cost.
 */

type Output = Record<string, unknown>;

/** The most attempts kept, the newest ones: as many as a node's `retry` may ask for. A person's retries count too. */
export const JUDGE_ATTEMPTS_KEPT = 10;

/** How an attempt ended. */
export interface AttemptEnd {
  at: Date;
  code: string | null | undefined;
  message: string | null | undefined;
}

/** The earlier attempts as they stand on `output`, to be carried onto what replaces it. Nothing when there are none. */
export function keptAttempts(output: Output | null | undefined): { previousAttempts?: unknown[] } {
  return Array.isArray(output?.previousAttempts) && output.previousAttempts.length > 0 ? { previousAttempts: output.previousAttempts } : {};
}

/**
 * What a judge step begins its next attempt with: the attempts before it, oldest first, the one that just ended last.
 * An attempt that never got an answer (the host was offline) has its code and its sentence only.
 */
export function nextAttemptOutput(output: Output | null | undefined, end: AttemptEnd): { previousAttempts: unknown[] } {
  const attempt = {
    at: end.at.toISOString(),
    code: end.code ?? null,
    message: end.message ? cutText(end.message, 512) : null,
    costUsd: typeof output?.costUsd === "number" ? output.costUsd : null,
    durationMs: typeof output?.durationMs === "number" ? output.durationMs : null,
    ...(output?.failure !== undefined ? { failure: output.failure } : {}),
  };
  return { previousAttempts: [...(keptAttempts(output).previousAttempts ?? []), attempt].slice(-JUDGE_ATTEMPTS_KEPT) };
}

/** What each attempt at a judge step reported to have cost: the earlier ones, then its own. */
export function attemptCosts(output: Output | null | undefined): unknown[] {
  const earlier = (keptAttempts(output).previousAttempts ?? []).map((attempt) => (attempt as Output | null)?.costUsd);
  return [...earlier, output?.costUsd];
}
