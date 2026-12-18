import { cutText } from "@pdmux/core";

import { keptLost } from "./exec-lost";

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

/** Adds up what was reported; null when nothing was. */
function sum(costs: readonly unknown[]): number | null {
  const reported = costs.filter((cost): cost is number => typeof cost === "number");
  return reported.length > 0 ? reported.reduce((total, cost) => total + cost, 0) : null;
}

const costOf = (attempt: unknown): unknown => (isOutput(attempt) ? attempt.costUsd : null);

/**
 * The earlier attempts as they stand on `output`, to be carried onto what replaces it, with what the attempts that are no
 * longer among them cost (`earlierCostUsd`). Nothing when there are none.
 */
export function keptAttempts(output: Output | null | undefined): { previousAttempts?: unknown[]; earlierCostUsd?: number } {
  return {
    ...(Array.isArray(output?.previousAttempts) && output.previousAttempts.length > 0 ? { previousAttempts: output.previousAttempts } : {}),
    ...(typeof output?.earlierCostUsd === "number" ? { earlierCostUsd: output.earlierCostUsd } : {}),
  };
}

/**
 * What a judge step begins its next attempt with: the attempts before it, oldest first, the one that just ended last.
 * An attempt that never got an answer (the host was offline) has its code and its sentence only. Of one that is dropped
 * because there are too many, what it cost stays.
 */
export function nextAttemptOutput(output: Output | null | undefined, end: AttemptEnd): { previousAttempts: unknown[]; earlierCostUsd?: number } {
  const costUsd = ownCost(output);
  const attempt = {
    at: end.at.toISOString(),
    code: end.code ?? null,
    message: end.message ? cutText(end.message, 512) : null,
    costUsd,
    durationMs: typeof output?.durationMs === "number" ? output.durationMs : null,
    // Its answer may still come, after the step stopped waiting for it: what it cost is found by this (`withLateCost`).
    ...(end.commandId && (costUsd === null || Array.isArray(output?.votes)) && !isOutput(output?.result) ? { commandId: end.commandId } : {}),
    ...(output?.failure !== undefined ? { failure: output.failure } : {}),
    // The answers it had got, of a judge that asks several times: they were paid for, and nothing was decided by them.
    ...(Array.isArray(output?.votes) ? { votes: output.votes } : {}),
  };
  const kept = keptAttempts(output);
  const attempts = [...(kept.previousAttempts ?? []), attempt];
  const earlier = sum([kept.earlierCostUsd, ...attempts.slice(0, -JUDGE_ATTEMPTS_KEPT).map(costOf)]);
  return { previousAttempts: attempts.slice(-JUDGE_ATTEMPTS_KEPT), ...(earlier !== null ? { earlierCostUsd: earlier } : {}) };
}

/**
 * A judge step's own cost: on its output once it was read, with the answer itself until then, and for good when nobody reads it
 * any more. Both at once are a judge that asks several times: the answers it has counted, and the one it has not.
 */
function ownCost(output: Output | null | undefined): number | null {
  return sum([output?.costUsd, isOutput(output?.verdict) ? output.verdict.costUsd : null]);
}

/**
 * The output of a judge step whose earlier attempt got its answer after the next one began: what it cost goes onto that
 * attempt, or to those that are no longer kept when none of them waits for `commandId`. ⚠ THE COST ONLY: the answer came
 * too late to be used or shown.
 */
export function withLateCost(output: Output | null | undefined, commandId: string, costUsd: number): Output {
  const { previousAttempts: earlier = [], earlierCostUsd = 0 } = keptAttempts(output);
  if (!earlier.some((attempt) => isOutput(attempt) && attempt.commandId === commandId)) return { ...output, earlierCostUsd: earlierCostUsd + costUsd };
  return {
    ...output,
    previousAttempts: earlier.map((attempt) => {
      if (!isOutput(attempt) || attempt.commandId !== commandId) return attempt;
      const { commandId: _answered, ...rest } = attempt;
      return { ...rest, costUsd: sum([rest.costUsd, costUsd]) };
    }),
  };
}

/** The steps that can have an AI answer the CLI's questions (`questions`, `ask-desk.ts`). */
export const ANSWERING_STEPS: ReadonlySet<string> = new Set(["agent.task", "agent.wait"]);

/**
 * What the AI's answers to the CLI's questions cost in a step: on its output once it ended, with the state it keeps between
 * questions (`ask-desk.ts`) until then, and an answer nobody read before the step was closed.
 */
export function answersCost(output: Output | null | undefined): number | null {
  const open = isOutput(output?.desk) ? output.desk.costUsd : null;
  const unread = isOutput(output?.deskResult) && isOutput(output.deskResult.verdict) ? output.deskResult.verdict.costUsd : null;
  return sum([typeof output?.costUsd === "number" ? output.costUsd : open, unread]);
}

/** The output of such a step whose AI answered after the step had given it up: what that cost is counted, where `answersCost` reads it. */
export function withLateAnswer(output: Output | null | undefined, costUsd: number): Output {
  if (typeof output?.costUsd === "number") return { ...output, costUsd: output.costUsd + costUsd };
  const desk = isOutput(output?.desk) ? output.desk : {};
  return { ...output, desk: { ...desk, costUsd: (sum([desk.costUsd]) ?? 0) + costUsd } };
}

/**
 * What a step begins its next attempt with. A judge keeps its earlier attempts. A task or a wait keeps what the answers to
 * the CLI's questions cost, which the next attempt counts on from, and nothing else. A command keeps which of its attempts lost
 * their answer. Any other step begins empty.
 */
export function nextOutput(nodeType: string, output: Output | null | undefined, end: AttemptEnd): Output | null {
  if (nodeType === "agent.judge") return nextAttemptOutput(output, end);
  if (nodeType === "host.exec") {
    const lost = keptLost(output);
    return lost.lostAnswers ? lost : null;
  }
  const cost = ANSWERING_STEPS.has(nodeType) ? answersCost(output) : null;
  return cost !== null && cost > 0 ? { desk: { costUsd: cost } } : null;
}

/** What each attempt at a judge step reported to have cost: the earlier ones, then its own. */
export function attemptCosts(output: Output | null | undefined): unknown[] {
  const { previousAttempts = [], earlierCostUsd } = keptAttempts(output);
  return [earlierCostUsd, ...previousAttempts.map(costOf), ownCost(output)];
}
