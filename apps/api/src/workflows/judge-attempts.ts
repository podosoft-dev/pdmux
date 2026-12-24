import { cutText } from "@pdmux/core";
import { nextExecOutput } from "./exec-attempts";
import { keptOffer } from "./judge-hosts";
import { answerSignIns, apiKeyTogether, keptApiKey, signInOutput, signInsOf, withAnswer, type ApiKeySource, type JudgeApiKey } from "./judge-login";
import { keptLost } from "./exec-lost";
import { keptAi, pickedAiOf } from "./pick-ai";
import { sumCosts as sum } from "./reported-cost";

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
  /** When it began; a command keeps it (`exec-attempts.ts`). */
  startedAt?: Date | null;
  code: string | null | undefined;
  message: string | null | undefined;
  commandId?: string | null;
}

const costOf = (attempt: unknown): unknown => (isOutput(attempt) ? attempt.costUsd : null);

/**
 * The earlier attempts as they stand on `output`, to be carried onto what replaces it, with what the attempts that are no
 * longer among them cost (`earlierCostUsd`) and how their CLI was signed in (`earlierApiKey`), and the AI this one chose (`keptAi`).
 * Nothing when there are none.
 */
export function keptAttempts(output: Output | null | undefined): { previousAttempts?: unknown[]; earlierCostUsd?: number; earlierApiKey?: JudgeApiKey; ai?: unknown; aiPassed?: unknown } {
  const earlierApiKey = keptApiKey(output?.earlierApiKey);
  return {
    ...(Array.isArray(output?.previousAttempts) && output.previousAttempts.length > 0 ? { previousAttempts: output.previousAttempts } : {}),
    ...(typeof output?.earlierCostUsd === "number" ? { earlierCostUsd: output.earlierCostUsd } : {}),
    ...(earlierApiKey ? { earlierApiKey } : {}),
    ...keptAi(output),
  };
}

/**
 * What a judge step begins its next attempt with: the attempts before it, oldest first, the one that just ended last.
 * An attempt that never got an answer (the host was offline) has its code and its sentence only. Of one that is dropped
 * because there are too many, what it cost stays.
 */
export function nextAttemptOutput(output: Output | null | undefined, end: AttemptEnd): { previousAttempts: unknown[]; earlierCostUsd?: number; earlierApiKey?: JudgeApiKey } {
  const costUsd = ownCost(output);
  const ai = pickedAiOf(output);
  const attempt = {
    at: end.at.toISOString(),
    code: end.code ?? null,
    message: end.message ? cutText(end.message, 512) : null,
    // By its name: the next attempt may choose another.
    ...(ai ? { ai: ai.name } : {}),
    costUsd,
    // As its cost: on the output once it was read, with the answer itself until then.
    ...signInOutput(output?.verdict),
    ...signInOutput(output),
    durationMs: typeof output?.durationMs === "number" ? output.durationMs : null,
    // Its answer may still come, after the step stopped waiting for it: what it cost is found by this (`withLateCost`).
    ...(end.commandId && (costUsd === null || Array.isArray(output?.votes)) && !isOutput(output?.result) ? { commandId: end.commandId } : {}),
    ...(output?.failure !== undefined ? { failure: output.failure } : {}),
    // The hosts it could choose from: the answer it did not use names one of them by its id.
    ...keptOffer(output),
    // The answers it had got, of a judge that asks several times: they were paid for, and nothing was decided by them.
    ...(Array.isArray(output?.votes) ? { votes: output.votes } : {}),
  };
  const kept = keptAttempts(output);
  const attempts = [...(kept.previousAttempts ?? []), attempt];
  const dropped = attempts.slice(0, -JUDGE_ATTEMPTS_KEPT);
  const earlier = sum([kept.earlierCostUsd, ...dropped.map(costOf)]);
  const earlierApiKey = apiKeyTogether([...earlierSignIns(kept), ...dropped.flatMap(signInsOf)]);
  return { previousAttempts: attempts.slice(-JUDGE_ATTEMPTS_KEPT), ...(earlier !== null ? { earlierCostUsd: earlier } : {}), ...(earlierApiKey ? { earlierApiKey } : {}) };
}

/**
 * A judge step's own cost: on its output once it was read, with the answer itself until then, and for good when nobody reads it
 * any more. Both at once are a judge that asks several times: the answers it has counted, and the one it has not.
 */
function ownCost(output: Output | null | undefined): number | null {
  return sum([output?.costUsd, isOutput(output?.verdict) ? output.verdict.costUsd : null]);
}

/** How the attempts that are no longer kept were signed in, as one part; none when they cost nothing. */
function earlierSignIns(kept: ReturnType<typeof keptAttempts>): Array<JudgeApiKey | null> {
  return kept.earlierCostUsd === undefined ? [] : [kept.earlierApiKey ?? null];
}

/** How each answer of a judge step that has a cost was signed in, of every attempt: what `attemptCosts` is for their costs. */
export function attemptSignIns(output: Output | null | undefined): Array<JudgeApiKey | null> {
  const kept = keptAttempts(output);
  return [...earlierSignIns(kept), ...(kept.previousAttempts ?? []).flatMap(signInsOf), ...signInsOf(output)];
}

/**
 * The output of a step whose earlier attempt got its answer after the next one began: what it cost goes onto that
 * attempt, or to those that are no longer kept when none of them waits for `commandId`. ⚠ THE COST ONLY: the answer came
 * too late to be used or shown. How its CLI was signed in (`signIn`) goes where the cost goes.
 */
export function withLateCost(output: Output | null | undefined, commandId: string, costUsd: number, signIn: { apiKeySource?: ApiKeySource } = {}): Output {
  const kept = keptAttempts(output);
  const { previousAttempts: earlier = [], earlierCostUsd = 0 } = kept;
  if (!earlier.some((attempt) => isOutput(attempt) && attempt.commandId === commandId)) {
    const { earlierApiKey: _before, ...rest } = output ?? {};
    const earlierApiKey = apiKeyTogether([...earlierSignIns(kept), ...signInsOf({ costUsd, ...signIn })]);
    return { ...rest, earlierCostUsd: earlierCostUsd + costUsd, ...(earlierApiKey ? { earlierApiKey } : {}) };
  }
  return {
    ...output,
    previousAttempts: earlier.map((attempt) => {
      if (!isOutput(attempt) || attempt.commandId !== commandId) return attempt;
      const { commandId: _answered, ...rest } = attempt;
      return { ...rest, costUsd: sum([rest.costUsd, costUsd]), ...signIn };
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
export function withLateAnswer(output: Output | null | undefined, costUsd: number, signIn: { apiKeySource?: ApiKeySource } = {}): Output {
  if (typeof output?.costUsd === "number") return withAnswer(output, { costUsd, ...signIn });
  return { ...output, desk: withAnswer(isOutput(output?.desk) ? output.desk : {}, { costUsd, ...signIn }) };
}

/**
 * What a step begins its next attempt with. A judge and a command keep their earlier attempts, a command also which of them lost
 * their answer. A task or a wait keeps what the answers to the CLI's questions cost, which the next attempt counts on from, and
 * nothing else. Any other step begins empty.
 */
export function nextOutput(nodeType: string, output: Output | null | undefined, end: AttemptEnd): Output | null {
  if (nodeType === "agent.judge") return nextAttemptOutput(output, end);
  if (nodeType === "host.exec") return { ...nextExecOutput(output, end), ...keptLost(output) };
  if (nodeType === "agent.run") return nextRunOutput(output, end);
  const cost = ANSWERING_STEPS.has(nodeType) ? answersCost(output) : null;
  const judgeApiKey = apiKeyTogether(answerSignIns(output));
  return cost !== null && cost > 0 ? { desk: { costUsd: cost, ...(judgeApiKey ? { judgeApiKey } : {}) } } : null;
}

/** What an `agent.run` begins its next attempt with: as a judge's, and of each attempt the conversation, which a person may go on from, and why it counts as 0. */
function nextRunOutput(output: Output | null | undefined, end: AttemptEnd): Output {
  const next = nextAttemptOutput(output, end);
  const last = next.previousAttempts.at(-1);
  const of = Object.fromEntries(["conversationId", "transcriptPath", "turns", "startedAt", "reportProblem"].flatMap((key) => (output?.[key] === undefined ? [] : [[key, output[key]]])));
  return { ...next, previousAttempts: [...next.previousAttempts.slice(0, -1), isOutput(last) ? { ...last, ...of } : last] };
}

/** What each attempt at a judge step reported to have cost: the earlier ones, then its own. */
export function attemptCosts(output: Output | null | undefined): unknown[] {
  const { previousAttempts = [], earlierCostUsd } = keptAttempts(output);
  return [earlierCostUsd, ...previousAttempts.map(costOf), ownCost(output)];
}
