/**
 * What a person may change in a run, and what people have changed, as the run view reads it.
 *
 * ⚠ THE API DECIDES; THIS ONLY HIDES BUTTONS IT WOULD REFUSE. Which step is still ahead
 * and which one stopped the run are the engine's rules (`stepHasStarted`, the frontier's
 * `unhandled`), imported from `@pdmux/core` rather than restated, so a button shown here is
 * one the API takes at the revision the screen read.
 */
import { isTriggerType, workflowFrontier, type StepState, type WorkflowDefinition } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { TIMELINE_LIMIT } from "./run-model";
import type { WorkflowRunChange, WorkflowRunView, WorkflowStepView } from "./types";

type Copy = Messages["workflows"];

/** Runs a person may still change the rest of. */
const EDITABLE_RUN = new Set(["pending", "queued", "running", "paused", "needs-attention"]);

/** The nodes a person may still change: every step the run has not taken, never the trigger. */
export function editableNodes(run: Pick<WorkflowRunView, "status">, definition: WorkflowDefinition | null, steps: readonly WorkflowStepView[]): Set<string> {
  if (!definition || !EDITABLE_RUN.has(run.status)) return new Set();
  const started = new Set(steps.filter((step) => step.started).map((step) => step.nodeId));
  return new Set(definition.nodes.filter((node) => !isTriggerType(node.type) && !started.has(node.id)).map((node) => node.id));
}

/** The nodes a person touched, for the mark on the graph: a step edited, put in, tried again or passed over. */
export function changedNodes(changes: readonly WorkflowRunChange[]): Set<string> {
  const out = new Set<string>();
  for (const change of changes) {
    if (change.action === "insert" && change.newNodeId) out.add(change.newNodeId);
    else if (change.action !== "delete" && change.action !== "insert" && change.nodeId) out.add(change.nodeId);
  }
  return out;
}

function phaseOf(status: string): StepState["phase"] {
  if (status === "succeeded" || status === "skipped") return status;
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "needs-attention") return "paused";
  return "active";
}

/**
 * The step a person may try again or pass over: the one that needs attention, or the
 * failure that ended the run when no other branch was cut off with it. Null otherwise.
 */
export function recoverableStep(run: Pick<WorkflowRunView, "status">, definition: WorkflowDefinition | null, steps: readonly WorkflowStepView[]): WorkflowStepView | null {
  if (run.status === "needs-attention") return steps.find((step) => step.status === "needs-attention") ?? null;
  if (run.status !== "failed" || !definition || steps.some((step) => step.code === "RUN_ENDED")) return null;
  const states = new Map(steps.map((step) => [step.nodeId, { phase: phaseOf(step.status), branch: step.branch }] as const));
  const unhandled = new Set(workflowFrontier(definition, states).unhandled);
  return steps.find((step) => step.status === "failed" && unhandled.has(step.nodeId)) ?? null;
}

export type TimelineEvent = { kind: "step"; at: string; step: WorkflowStepView } | { kind: "change"; at: string; change: WorkflowRunChange };

/** Steps and people's changes in the order they happened, the newest `limit`, with the rest counted. */
export function timelineEvents(steps: readonly WorkflowStepView[], changes: readonly WorkflowRunChange[], limit = TIMELINE_LIMIT): { entries: TimelineEvent[]; dropped: number } {
  const all: TimelineEvent[] = [
    ...steps.map((step): TimelineEvent => ({ kind: "step", at: step.createdAt, step })),
    ...changes.map((change): TimelineEvent => ({ kind: "change", at: change.at, change })),
  ];
  // Stable: a change and the step it made at the same instant keep their own order.
  const sorted = all.map((event, index) => ({ event, index })).sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || a.index - b.index).map(({ event }) => event);
  const dropped = Math.max(0, sorted.length - limit);
  return { entries: sorted.slice(dropped), dropped };
}

/** One change in words: who did what to which step. The setting names, never their values. */
export function changeText(change: WorkflowRunChange, titleOf: (nodeId: string) => string, copy: Copy): string {
  const words = copy.runView.changes as Record<string, string>;
  // An interrupt handed to the agent and not answered within the bound may still stop a turn:
  // said apart, so "stopped 0 of 2" is not read as "nothing reached the sessions".
  const unconfirmed = change.interrupts?.filter((entry) => entry.outcome === "SENT_UNCONFIRMED").length ?? 0;
  const template = change.action === "insert"
    ? (change.position === "before" ? words.insertBefore : words.insertAfter)
    : (change.action === "cancel" && unconfirmed > 0 ? words.cancelUnconfirmed : words[change.action]);
  return fmt(template ?? change.action, {
    name: change.byName,
    node: change.nodeId ? titleOf(change.nodeId) : "",
    added: change.newNodeId ? titleOf(change.newNodeId) : "",
    sessions: change.interrupts?.length ?? 0,
    stopped: change.interrupts?.filter((entry) => entry.outcome === "ok").length ?? 0,
    unconfirmed,
  });
}
