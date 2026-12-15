/**
 * An `agent.task` step as its run page reads it: the inner actions the engine kept on the
 * step's output (`actions`), drawn as sub-entries under the step, and what the task came to,
 * as one sentence.
 *
 * ⚠ THE OUTPUT IS THE ENGINE'S, AND A PERSON MAY HAVE EDITED NOTHING ELSE. Every field is
 * checked for its shape before it is read: a run started before a change to this shape, or
 * a step that never got past its prompt, shows what it has and no more.
 */
import { TASK_NO_RESULT, TASK_TYPE } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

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

/** A task's working state and inner actions: the timeline lists the actions, and the rest is the engine's own. */
const TASK_INNER = new Set(["actions", "phase", "doneAt", "sawWork"]);

/** Whether a step's output field is shown as output: all of them but a task's working state. */
export function shownOutputKey(nodeType: string, key: string): boolean {
  return nodeType !== TASK_TYPE || !TASK_INNER.has(key);
}

/** Why a read found no outcome, in words: what was wrong with the file, never what was in it. */
export function noResultText(reason: string | undefined, copy: Copy): string {
  const words = copy.runView.task.reasons as Record<string, string>;
  return (reason && words[reason]) || words.unknown || "";
}

/** One sub-entry's words: "Prompt sent", "The turn ended", "Result read: done". */
export function taskActionText(action: TaskActionView, copy: Copy): string {
  const words = copy.runView.task;
  switch (action.what) {
    case "prompt":
      return words.promptSent;
    case "nudge":
      return words.nudgeSent;
    case "turn":
      // A branch the turn ended on, or the code of a failure: the code follows the words, never leads.
      return (words.turn as Record<string, string>)[action.outcome] ?? fmt(words.turnFailed, { code: action.outcome });
    case "read":
      return action.outcome === TASK_NO_RESULT ? fmt(words.readNone, { reason: noResultText(action.reason, copy) }) : fmt(words.readOutcome, { outcome: action.outcome });
  }
}

/**
 * What a finished task came to, as one sentence: the outcome and what matched it, or that it
 * found none and why, with the reminders it sent. Nothing while the step has not finished, or
 * for a task that reads no result file (its branch says how the turn ended).
 */
export function taskOutcomeText(nodeType: string, branch: string | null, output: Record<string, unknown> | null, copy: Copy): string | null {
  if (nodeType === "host.exec") return execOutcomeText(branch, output, copy);
  if (nodeType !== TASK_TYPE || !output || branch === null) return null;
  const words = copy.runView.task;
  const nudges = typeof output.nudges === "number" ? output.nudges : 0;
  const after = nudges > 0 ? ` ${fmt(words.afterNudges, { count: nudges })}` : "";
  const value = typeof output.value === "string" ? output.value : "";
  if (typeof output.outcome === "string") return `${fmt(value ? words.outcomeMatched : words.outcome, { outcome: output.outcome, value })}${after}`;
  if (branch === TASK_NO_RESULT) return `${fmt(words.noResult, { reason: noResultText(typeof output.reason === "string" ? output.reason : undefined, copy) })}${after}`;
  return null;
}

/**
 * What a command with outcomes decided, in a sentence: the outcome it gave and, when no line leaves
 * it, that the step took the built-in branch instead. A command without outcomes has none.
 */
function execOutcomeText(branch: string | null, output: Record<string, unknown> | null, copy: Copy): string | null {
  if (!output || typeof output.outcome !== "string" || output.values === undefined) return null;
  const words = copy.runView.execOutcome;
  if (output.unconnected !== true) return fmt(words.taken, { outcome: output.outcome });
  // A failed command has no branch recorded: it took `failure`.
  return fmt(words.unconnected, { outcome: output.outcome, branch: branch ?? "failure" });
}
