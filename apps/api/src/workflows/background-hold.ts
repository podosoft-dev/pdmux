/**
 * A wait that does not take an idle CLI for a finished one while the work it left running goes on
 * (`waitBackground` of `agent.wait` and `agent.task`, WORKFLOWS.md §3.6.2).
 *
 * ⚠ NOTHING IS REMEMBERED. Every heartbeat is judged by its own count, so a restarted server, a
 * paused run and a CLI that was cleared all go by what the host says now. The count on the step's
 * output is for the run's page alone, and the engine never reads it back as a fact.
 */
import { backgroundLeft, waitBackground, type WorkflowNode } from "@pdmux/core";
import type { MuxActivity } from "@pdmux/protocol";

type Output = Record<string, unknown>;

/**
 * How many background tasks hold a settled turn open; 0 lets it end.
 *
 * Only a turn that ended by itself (`idle`) waits: the CLI wakes when a result comes back. A
 * question, an interrupted or failed turn and a person's typing on its own branch end the wait now.
 */
export function backgroundHold(node: Pick<WorkflowNode, "config">, activity: MuxActivity, settled: { kind: string; branch?: string | null | undefined }): number {
  return settled.kind === "done" && settled.branch === "idle" ? backgroundLeft(activity, waitBackground(node.config)) : 0;
}

/** What a wait that ran out of time says: the last state, and what was still running where that held it. */
export function waitTimeoutMessage(activity: MuxActivity | undefined, left: number): string {
  return `The session did not settle in time (last ${activity?.state ?? "unknown"}${left > 0 ? `, ${left} background task(s) still running` : ""})`;
}

/** The count a step shows while it is held, for its output; empty when nothing holds it. */
export function heldBackground(activity: MuxActivity | undefined, left: number): { background?: MuxActivity["background"] } {
  return left > 0 ? { background: activity?.background } : {};
}

/** Whether what a waiting step shows of its background work changed, so an open run page has to be told. */
export function backgroundShownChanged(before: Output | null | undefined, after: Output | null | undefined): boolean {
  return JSON.stringify(before?.background ?? null) !== JSON.stringify(after?.background ?? null);
}
