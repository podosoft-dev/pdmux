import { cutText } from "@pdmux/core";

/**
 * The earlier attempts of an `agent.judge` step, on the step's own output. A retry starts the step over, and without these
 * nobody could say afterwards what the attempt before had answered, why that was not used, or what it cost.
 */

type Output = Record<string, unknown>;

const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);

/** The most attempts kept, the newest ones: as many as a node's `retry` may ask for. A person's retries count too. */
export const JUDGE_ATTEMPTS_KEPT = 10;

/** How an attempt ended. `commandId` is the request it was waiting for, when it ended without an answer. */
export interface AttemptEnd {
  at: Date;
  code: string | null | undefined;
  message: string | null | undefined;
  commandId?: string | null;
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
  const costUsd = ownCost(output);
  const attempt = {
    at: end.at.toISOString(),
    code: end.code ?? null,
    message: end.message ? cutText(end.message, 512) : null,
    costUsd,
    durationMs: typeof output?.durationMs === "number" ? output.durationMs : null,
    // Its answer may still come, after the step stopped waiting for it: what it cost is found by this (`withLateCost`).
    ...(end.commandId && costUsd === null && !isOutput(output?.result) ? { commandId: end.commandId } : {}),
    ...(output?.failure !== undefined ? { failure: output.failure } : {}),
  };
  return { previousAttempts: [...(keptAttempts(output).previousAttempts ?? []), attempt].slice(-JUDGE_ATTEMPTS_KEPT) };
}

/** A judge step's own cost: on its output once it was read, with the answer itself until then, and for good when nobody reads it any more. */
function ownCost(output: Output | null | undefined): number | null {
  const answered = isOutput(output?.verdict) ? output.verdict.costUsd : null;
  return typeof output?.costUsd === "number" ? output.costUsd : typeof answered === "number" ? answered : null;
}

/**
 * The output of a judge step whose earlier attempt got its answer after the next one began: what it cost goes onto that
 * attempt. Null when no attempt waits for `commandId`. ⚠ THE COST ONLY: the answer came too late to be used or shown.
 */
export function withLateCost(output: Output | null | undefined, commandId: string, costUsd: number | null): Output | null {
  const earlier = keptAttempts(output).previousAttempts ?? [];
  if (costUsd === null || !earlier.some((attempt) => isOutput(attempt) && attempt.commandId === commandId)) return null;
  return {
    ...output,
    previousAttempts: earlier.map((attempt) => {
      if (!isOutput(attempt) || attempt.commandId !== commandId) return attempt;
      const { commandId: _answered, ...rest } = attempt;
      return { ...rest, costUsd };
    }),
  };
}

/**
 * What the AI's answers to the CLI's questions cost in a task step: on its output once it ended, with the state it keeps
 * between questions (`ask-desk.ts`) until then.
 */
export function answersCost(output: Output | null | undefined): number | null {
  const open = isOutput(output?.desk) ? output.desk.costUsd : null;
  return typeof output?.costUsd === "number" ? output.costUsd : typeof open === "number" ? open : null;
}

/**
 * What a step begins its next attempt with. A judge keeps its earlier attempts. A task keeps what the answers to the CLI's
 * questions cost, which the next attempt counts on from, and nothing else. Any other step begins empty.
 */
export function nextOutput(nodeType: string, output: Output | null | undefined, end: AttemptEnd): Output | null {
  if (nodeType === "agent.judge") return nextAttemptOutput(output, end);
  const cost = nodeType === "agent.task" ? answersCost(output) : null;
  return cost !== null && cost > 0 ? { desk: { costUsd: cost } } : null;
}

/** What each attempt at a judge step reported to have cost: the earlier ones, then its own. */
export function attemptCosts(output: Output | null | undefined): unknown[] {
  const earlier = (keptAttempts(output).previousAttempts ?? []).map((attempt) => (attempt as Output | null)?.costUsd);
  return [...earlier, ownCost(output)];
}
