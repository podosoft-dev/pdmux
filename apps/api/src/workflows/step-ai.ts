import { aiFitsStep, aiHosts, type AiHostFact, type AiOne, type AiPassed, type AiPlan } from "@pdmux/core";

import { RETRYABLE } from "./attempt-cause";
import { JUDGE_DEFAULT_TIMEOUT_SEC } from "./judge";
import { pickedAiOf } from "./pick-ai";

/**
 * An `agent.judge` or `agent.run` that chooses its AI by name (`ai`). Its host is fixed, so an AI is asked after on that one alone.
 * The step holds the AI's place itself, and its output says which one it is before the command leaves, which is what a server that
 * starts again meanwhile goes by.
 */
type Output = Record<string, unknown>;

/** What a judge ends with that has the next AI asked: its answer was wrong or none, or it took too long. */
export const ASKS_NEXT_AI: ReadonlySet<string> = new Set(["JUDGE_FAILED", "JUDGE_NO_ANSWER", "JUDGE_UNSAFE", "EXEC_TIMEOUT", "COMMAND_NOT_FOUND"]);
/**
 * Whether a judge that ended with `code` says something of its AI, which then rests for judges and runs. ⚠ NOT A WRONG ANSWER, nor a CLI
 * that this one host lacks, nor a time limit that the step set shorter than the usual one (`timeoutSec`): that says something of the step.
 */
export function restsAi(code: string | null | undefined, timeoutSec: unknown): boolean {
  return code === "JUDGE_FAILED" || (code === "EXEC_TIMEOUT" && !(typeof timeoutSec === "number" && timeoutSec < JUDGE_DEFAULT_TIMEOUT_SEC));
}

/**
 * The AIs this attempt of a judge has asked already: the earlier attempts after which it went on to the next one (`next`), back to the
 * one that ended the step. What never reached the host in between is passed over.
 */
export function askedBefore(output: Output | null | undefined): Set<string> {
  const asked = new Set<string>();
  const attempts = Array.isArray(output?.previousAttempts) ? (output.previousAttempts as Output[]) : [];
  for (const { ai, next, code } of [...attempts].reverse()) {
    if (next === true && typeof ai === "string") asked.add(ai);
    else if (!RETRYABLE.has(String(code))) break;
  }
  return asked;
}

/** `next`, the output of a judge's next attempt, with the mark that the one that just ended is followed by another AI. */
export function markedNext<T extends { previousAttempts: unknown[] }>(next: T): T {
  return { ...next, previousAttempts: next.previousAttempts.map((attempt, at, all) => (at === all.length - 1 ? { ...(attempt as Output), next: true } : attempt)) };
}

/** What is known of the step's host for one AI. */
export interface OnHost extends Omit<AiHostFact, "usable"> {
  /** The AI CLIs it says it has; null when it does not say. */
  programs: string[] | null;
  restingOn: ReadonlySet<string> | undefined;
}

export interface Chosen {
  ai: AiOne;
  list: string | null;
  leftPct: number | null;
}

/**
 * Goes through the AIs `plan` names for a step of `type` and takes the first that may be used on its host and has a place
 * (`place`, which says why when there is none).
 * Null when there is none, with why each was passed. ⚠ A HOST THAT IS AWAY PASSES NONE: the step says so itself, or waits for it.
 */
export async function chooseOnHost(plan: AiPlan, type: string, onHost: (ai: AiOne) => OnHost, asked: ReadonlySet<string>, place: (ai: AiOne) => Promise<"busy" | "held-up" | null>): Promise<{ chosen: Chosen | null; aiPassed: AiPassed[] }> {
  const aiPassed: AiPassed[] = [];
  for (const { name, ai, why: against } of plan.turns) {
    if (ai === null) {
      aiPassed.push({ name, why: against });
      continue;
    }
    // Its own attempt says what came of it.
    if (asked.has(ai.key)) continue;
    if (!aiFitsStep(type, ai.spec.program)) {
      aiPassed.push({ name, why: "step-unsupported" });
      continue;
    }
    const { programs, restingOn, ...fact } = onHost(ai);
    const { why } = aiHosts([{ ...fact, usable: programs?.includes(ai.spec.program) ?? true }], plan.minLeftPct, restingOn);
    if (why !== null) {
      aiPassed.push({ name, why });
      continue;
    }
    const taken = await place(ai);
    if (taken === null) return { chosen: { ai, list: plan.list, leftPct: fact.leftPct }, aiPassed };
    aiPassed.push({ name, why: taken });
    if (taken === "busy" && plan.whenBusy === "wait") break;
  }
  return { chosen: null, aiPassed };
}

/** The settings of a step with those of the AI on its `output`, as if the step had named them itself. */
export function withAiSettings(config: Output, output: Output | null | undefined): Output {
  const ai = pickedAiOf(output);
  return ai ? { ...config, ...(ai.model === null ? {} : { model: ai.model }), ...(ai.effort === null ? {} : { effort: ai.effort }) } : config;
}

