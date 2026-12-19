/**
 * An `agent.task` step as its run page reads it: the inner actions the engine kept on the
 * step's output (`actions`), drawn as sub-entries under the step, and what the task came to,
 * as one sentence.
 *
 * ⚠ THE OUTPUT IS THE ENGINE'S, AND A PERSON MAY HAVE EDITED NOTHING ELSE. Every field is
 * checked for its shape before it is read: a run started before a change to this shape, or
 * a step that never got past its prompt, shows what it has and no more.
 */
import { outcomeNameLabel, TASK_NO_RESULT, TASK_TYPE, type WorkflowNode } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { conditionLabel } from "./node-form";
import type { WorkflowStepView } from "./types";

type Copy = Messages["workflows"];

/** One thing a task did: sent its prompt or a reminder, saw the turn end, or read its result. */
export interface TaskActionView {
  what: "prompt" | "nudge" | "turn" | "read";
  at: string;
  outcome: string;
  reason?: string;
}

const WHATS = new Set(["prompt", "nudge", "turn", "read"]);

/** The task's actions on a step's output, oldest first; nothing for any other step. */
export function taskActions(nodeType: string, output: Record<string, unknown> | null): TaskActionView[] {
  if (nodeType !== TASK_TYPE || !Array.isArray(output?.actions)) return [];
  return output.actions.flatMap((action): TaskActionView[] => {
    if (typeof action !== "object" || action === null) return [];
    const { what, at, outcome, reason } = action as Record<string, unknown>;
    if (typeof what !== "string" || !WHATS.has(what) || typeof at !== "string" || typeof outcome !== "string") return [];
    return [{ what: what as TaskActionView["what"], at, outcome, ...(typeof reason === "string" ? { reason } : {}) }];
  });
}

/** A task's inner actions and decisions, listed by the timeline; its working state is the engine's own (`engine-output-keys.ts`). */
const TASK_INNER = new Set(["actions", "decisions"]);

/** Whether a step's output field is shown as output: all of them but a task's working state. */
export function shownOutputKey(nodeType: string, key: string): boolean {
  // The decisions are listed under the step; a waiting step has no other working state.
  if (nodeType === WAIT_TYPE) return key !== "decisions";
  return nodeType !== TASK_TYPE || !TASK_INNER.has(key);
}

const WAIT_TYPE = "agent.wait";

/** One answer the run gave to what the CLI asked, or the question it handed to a person. */
export interface DecisionView {
  /** `permission`, `plan` or `question`, as the engine recorded it; missing on a run before it did. */
  kind?: string;
  /**
   * `pdmux`: pdmux itself allowed the result file it told the CLI to write, or refused what the AI allowed (`refused`).
   * `held`: handed to a person who has not answered (yet); a run of before recorded that as `person`.
   */
  by: "ai" | "person" | "pdmux" | "held";
  /** Why pdmux refused it: `partial`, a command shown in part (also a record without it), or `outside`, a write outside the working folder. */
  refused?: string;
  /** Why it went to a person, as a code, when pdmux wrote the reason; `reason` is then its English. */
  why?: string;
  /** The value the rules name, or the judge program's own message, beside the words of `why`. */
  detail?: string;
  question: string;
  answer: string;
  reason: string;
}

/**
 * The step's decisions, oldest first; nothing for a step that cannot have any, or an entry that is not one.
 * A step that has not ended keeps them in its working state (`desk`, which is never listed as output): a
 * step that waits for a person's answer has made its earlier ones already, and they are read from there.
 */
export function taskDecisions(nodeType: string, output: Record<string, unknown> | null): DecisionView[] {
  if (nodeType !== TASK_TYPE && nodeType !== WAIT_TYPE) return [];
  const desk = output?.desk;
  const decisions = output?.decisions ?? (typeof desk === "object" && desk !== null ? (desk as Record<string, unknown>).decisions : undefined);
  if (!Array.isArray(decisions)) return [];
  return decisions.flatMap((entry): DecisionView[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { by, question, answer, reason, kind, why, detail, refused } = entry as Record<string, unknown>;
    if ((by !== "ai" && by !== "person" && by !== "pdmux" && by !== "held") || typeof question !== "string") return [];
    return [{ by, question, answer: typeof answer === "string" ? answer : "", reason: typeof reason === "string" ? reason : "", ...(typeof kind === "string" ? { kind } : {}), ...(typeof why === "string" ? { why } : {}), ...(typeof detail === "string" && detail ? { detail } : {}), ...(typeof refused === "string" ? { refused } : {}) }];
  });
}

/** Who answered: for a question handed to a person, that they are waited for while the step runs, and that it went to them once it ended. */
export function decisionByText(decision: DecisionView, stepStatus: string, copy: Copy): string {
  const by = copy.runView.task.by;
  if (decision.by !== "held") return by[decision.by];
  return ["succeeded", "failed", "skipped", "cancelled"].includes(stepStatus) ? by.heldEnded : by.held;
}

/** Why a decision was taken, in a sentence: the reader's language for pdmux's own answers, else the words recorded. */
export function decisionReasonText(decision: DecisionView, copy: Copy): string {
  // pdmux's own reason for handing a question over, in the reader's language; the AI's words and an older run's stay as written.
  const held = decision.why ? (copy.runView.task.held as Record<string, string>)[decision.why] : undefined;
  if (held) return decision.detail ? `${held} (${decision.detail})` : held;
  if (decision.by !== "pdmux") return decision.reason;
  // pdmux allows only its own result file; a refusal of before says no `refused`, and was a command shown in part.
  if (!decision.answer.startsWith("refuse")) return copy.runView.task.ownFile;
  return decision.refused === "outside" ? copy.runView.task.outsideRefused : copy.runView.task.partialRefused;
}

/** Why the last question went to a person, in a sentence; nothing for a step that held none back, or for a reason this screen does not know. */
export function decisionHeldText(output: Record<string, unknown> | null, copy: Copy): string | null {
  if (typeof output?.held !== "string") return null;
  return (copy.runView.task.held as Record<string, string>)[output.held] ?? null;
}

/** Why a read found no outcome, in words: what was wrong with the file, never what was in it. */
export function noResultText(reason: string | undefined, copy: Copy): string {
  const words = copy.runView.task.reasons as Record<string, string>;
  return (reason && words[reason]) || words.unknown || "";
}

/** A named outcome as a reader of the screen's language reads it: its label, else the name (`outcomeNameLabel` of the step's config). */
export type OutcomeWords = (name: string) => string;

/** One sub-entry's words: "Prompt sent", "The turn ended", "Result read: done". */
export function taskActionText(action: TaskActionView, copy: Copy, outcomeWords: OutcomeWords = (name) => name): string {
  const words = copy.runView.task;
  switch (action.what) {
    case "prompt":
      return words.promptSent;
    case "nudge":
      return words.nudgeSent;
    case "turn":
      // A branch the turn ended on, or the code of a failure: the code follows the words, never leads.
      // `failed` stands where the engine recorded no code; it is no word of the reader's.
      if (action.outcome === "failed") return words.turnUnfinished;
      return (words.turn as Record<string, string>)[action.outcome] ?? fmt(words.turnFailed, { code: action.outcome });
    case "read":
      return action.outcome === TASK_NO_RESULT ? fmt(words.readNone, { reason: noResultText(action.reason, copy) }) : fmt(words.readOutcome, { outcome: outcomeWords(action.outcome) });
  }
}

/**
 * What a finished task came to, as one sentence: the outcome and what matched it, or that it
 * found none and why, with the reminders it sent. Nothing while the step has not finished, or
 * for a task that reads no result file (its branch says how the turn ended).
 */
export function taskOutcomeText(nodeType: string, branch: string | null, output: Record<string, unknown> | null, copy: Copy, outcomeWords: OutcomeWords = (name) => name): string | null {
  if (nodeType === "host.exec") return execOutcomeText(branch, output, copy, outcomeWords);
  if (nodeType !== TASK_TYPE || !output || branch === null) return null;
  const words = copy.runView.task;
  const nudges = typeof output.nudges === "number" ? output.nudges : 0;
  const after = nudges > 0 ? ` ${fmt(words.afterNudges, { count: nudges })}` : "";
  const value = typeof output.value === "string" ? output.value : "";
  if (typeof output.outcome === "string") return `${fmt(value ? words.outcomeMatched : words.outcome, { outcome: outcomeWords(output.outcome), value })}${after}`;
  if (branch === TASK_NO_RESULT) return `${fmt(words.noResult, { reason: noResultText(typeof output.reason === "string" ? output.reason : undefined, copy) })}${after}`;
  return null;
}

/** A step's named outcomes as `node`'s author labelled them in `locale`, else as their names. */
function outcomeWordsOf(node: Pick<WorkflowNode, "config"> | null | undefined, locale: string): OutcomeWords {
  return (outcome) => outcomeNameLabel(node?.config, outcome, locale);
}

/** A task's sub-entry as the run's timeline says it: `taskActionText`, with the outcome it read in `node`'s labels for `locale`. */
export function stepActionText(action: TaskActionView, node: Pick<WorkflowNode, "config"> | null | undefined, copy: Copy, locale: string): string {
  return taskActionText(action, copy, outcomeWordsOf(node, locale));
}

/** What a run step came to, as its panel says it: `taskOutcomeText`, with the outcome read as `node`'s author labelled it in `locale`. */
export function stepOutcomeText(step: Pick<WorkflowStepView, "nodeType" | "branch" | "output">, node: Pick<WorkflowNode, "config"> | null | undefined, copy: Copy, locale: string): string | null {
  return taskOutcomeText(step.nodeType, step.branch, step.output, copy, outcomeWordsOf(node, locale));
}

/**
 * What a command with outcomes decided, in a sentence: the outcome it gave and, when no line leaves
 * it, that the step took the built-in branch instead. A command without outcomes has none.
 */
function execOutcomeText(branch: string | null, output: Record<string, unknown> | null, copy: Copy, outcomeWords: OutcomeWords): string | null {
  if (!output || typeof output.outcome !== "string" || output.values === undefined) return null;
  const words = copy.runView.execOutcome;
  if (output.unconnected !== true) return fmt(words.taken, { outcome: outcomeWords(output.outcome) });
  // A failed command has no branch recorded: it took `failure`. The branch reads as its line does on the graph.
  return fmt(words.unconnected, { outcome: outcomeWords(output.outcome), branch: conditionLabel(branch ?? "failure", copy) });
}
