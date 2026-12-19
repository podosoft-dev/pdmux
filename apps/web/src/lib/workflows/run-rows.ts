/**
 * The rows of a run's timeline as the page opens them: which one is open, which one opens with the page, what one
 * node's row is, and what a row says of a step that was tried more than once.
 *
 * ⚠ A ROW IS ONE STEP, NEVER ONE NODE. A step in a repeat group has a row for each pass, so everything here goes by
 * `step.id`: by the node, a press on the first pass opened the last one's detail.
 */
import { REPEAT_TYPE, type WorkflowDefinition } from "@pdmux/core";
import { currentSteps, isRunActive, latestSteps, stepElapsedMs } from "./run-model";
import { timelineEvents } from "./run-changes";
import { continueOffer, continueRefusalText } from "./run-continue";
import { stopStep } from "./run-end";
import type { Messages } from "#lib/i18n/messages.js";
import type { WorkflowRunChange, WorkflowRunDetail, WorkflowStepView } from "./types";

/** The row a press leaves open: the pressed one, or none when it was open. One is open at a time. */
export function pressRow(open: string | null, stepId: string): string | null {
  return open === stepId ? null : stepId;
}

/** The row open when a run's page opens: the step that stopped the run; none for a run that goes on or succeeded. */
export function openingRow(run: Pick<WorkflowRunDetail, "status" | "subject" | "steps">): string | null {
  return isRunActive(run.status) ? null : (stopStep(run)?.id ?? null);
}

/** A node's newest row: its last pass, or its only step. Null for a node the run has not reached. */
export function newestRow(steps: readonly WorkflowStepView[], nodeId: string): WorkflowStepView | null {
  return latestSteps(steps).get(nodeId) ?? null;
}

/**
 * How many of the newest lines a timeline has to draw for this step's to be one of them; 0 when it has no such step.
 * ⚠ AN OPEN LINE IS NEVER DROPPED: a live run adds lines, and the bound would take the oldest, the open one, away.
 */
export function linesBack(steps: readonly WorkflowStepView[], changes: readonly WorkflowRunChange[], stepId: string | null): number {
  if (stepId === null) return 0;
  const { entries } = timelineEvents(steps, changes, Number.POSITIVE_INFINITY);
  const at = entries.findIndex((event) => event.kind === "step" && event.step.id === stepId);
  return at < 0 ? 0 : entries.length - at;
}

/**
 * What the card above the timeline shows: the steps under way now, one that needs a person first. A repeat group is
 * left out while a step inside it runs, which says more. Of an ended run only its clean-up may still be under way.
 */
export function stepsNow(run: Pick<WorkflowRunDetail, "status" | "cleanup" | "steps">, definition: WorkflowDefinition | null): WorkflowStepView[] {
  const cleaning = !isRunActive(run.status);
  if (cleaning && run.cleanup?.status !== "running") return [];
  const current = currentSteps(cleaning ? run.steps.filter((step) => step.cleanup) : run.steps);
  const groups = new Map((definition?.nodes ?? []).map((node) => [node.id, node.group] as const));
  const entered = new Set(current.map((step) => groups.get(step.nodeId)));
  const shown = current.filter((step) => step.nodeType !== REPEAT_TYPE || !entered.has(step.nodeId));
  return [...shown.filter((step) => step.status === "needs-attention"), ...shown.filter((step) => step.status !== "needs-attention")];
}

/**
 * How many times a step was tried. The server counts the tries after the first: 0 on a step that was tried once.
 * ⚠ IT COUNTS THE NEXT ONE AS SOON AS IT IS DUE: a step in the queue, for its delay or a free place, has not made it yet.
 */
export function attemptsMade(step: Pick<WorkflowStepView, "attempt" | "status">): number {
  return step.status === "queued" ? Math.max(1, step.attempt) : Math.max(0, step.attempt) + 1;
}

/** When a row says its step began: the first attempt, or when the step was made while it waits for its turn. */
export function rowStart(step: Pick<WorkflowStepView, "firstStartedAt" | "startedAt" | "createdAt">): string {
  return step.firstStartedAt ?? step.startedAt ?? step.createdAt;
}

/** The attempt a step is on or ended with, beside the whole time its row says; null for a step that was tried once. */
export function lastAttempt(step: WorkflowStepView, now: number, runEnd: string | null = null): { at: string; elapsedMs: number | null } | null {
  if (attemptsMade(step) < 2 || !step.startedAt) return null;
  return { at: step.startedAt, elapsedMs: stepElapsedMs({ ...step, firstStartedAt: null }, now, runEnd) };
}

/** What the buttons of a step ask the page to do. */
export type StepAct = "retry" | "skip" | "continue" | "edit" | "insert-before" | "insert-after" | "delete";

/** What a person may do to a step, as the API would take it. */
export interface StepOffer {
  /** Try it again, or skip it: the step that stopped the run. */
  recover: boolean;
  /** Edit it, put a step before or after it, take it out: a step the run has not started. */
  edit: boolean;
  /** Start a new run from it. */
  goOn: boolean;
  /** Why no new run can start from it, in a sentence. */
  refusal: string | null;
}

export const NO_OFFER: StepOffer = { recover: false, edit: false, goOn: false, refusal: null };

/**
 * What can be done on a node's newest row, or on a node with no row yet (`stepId` null). ⚠ NOTHING ON AN EARLIER PASS:
 * the API acts on the node as it stands now, not on the pass whose row is open.
 */
export function stepOffer(
  run: WorkflowRunDetail,
  definition: WorkflowDefinition | null,
  allowed: { mayChange: boolean; editable: ReadonlySet<string>; recoverable: WorkflowStepView | null },
  at: { nodeId: string; stepId: string | null },
  words: { titleOf: (nodeId: string) => string; copy: Messages["workflows"] },
): StepOffer {
  if (!allowed.mayChange || (newestRow(run.steps, at.nodeId)?.id ?? null) !== at.stepId) return NO_OFFER;
  const plan = continueOffer(run, definition, at.nodeId);
  return {
    recover: at.stepId !== null && allowed.recoverable?.nodeId === at.nodeId,
    edit: allowed.editable.has(at.nodeId),
    goOn: plan?.ok === true,
    refusal: continueRefusalText(plan, words.titleOf, words.copy),
  };
}
