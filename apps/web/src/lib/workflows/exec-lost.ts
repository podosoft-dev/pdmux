/**
 * What a command that may run again (`retryLost`) says of its attempts whose answer was lost: which one, when and why. The
 * engine's step output is stored data, so every field is checked before it is read (`exec-lost.ts` in the API).
 */
import { fmt } from "#lib/i18n/index.js";
import type { WorkflowStepView } from "./types";

export interface LostAnswersCopy {
  silent: string;
  noResult: string;
}

/** One sentence for each attempt of a command step that lost its answer, oldest first; none for any other step. */
export function lostAnswerLines(nodeType: string, output: Record<string, unknown> | null, copy: LostAnswersCopy, time: (iso: string) => string): string[] {
  if (nodeType !== "host.exec" || !Array.isArray(output?.lostAnswers)) return [];
  return output.lostAnswers.flatMap((value: unknown): string[] => {
    const lost = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    if (typeof lost.attempt !== "number" || typeof lost.at !== "string") return [];
    return [fmt(lost.reason === "silent" ? copy.silent : copy.noResult, { attempt: lost.attempt, time: time(lost.at) })];
  });
}

/**
 * Whether a command that lost an answer goes on by itself: its message then tells a person to look at the host first, which is
 * asked of them only once no attempt is left.
 */
export function goesOnAfterLost(step: Pick<WorkflowStepView, "status" | "code" | "output">): boolean {
  return Array.isArray(step.output?.lostAnswers) && step.code === "EXEC_UNCONFIRMED" && (step.status === "queued" || step.status === "running" || step.status === "waiting");
}
