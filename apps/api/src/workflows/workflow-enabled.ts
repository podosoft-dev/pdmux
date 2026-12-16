/**
 * When a workflow was last switched on, for `issue.find`'s `skip.createdBefore: "enabled"`: a workflow switched on over a
 * project that already has issues starts with the ones made from then on.
 */
import type { IssueQuery } from "../issue-trackers";
import type { Workflow } from "./workflow.entity";

type Switch = Pick<Workflow, "enabled" | "enabledAt" | "updatedAt">;

/**
 * The time to keep when a person switches the workflow on or off, or saves a new one (`before`: null).
 *
 * Off to on is a new start, so what was made while it was off is passed over. On again while on changes nothing, and off keeps
 * the time for a run started by hand. ⚠ `pausedItself`: A WORKFLOW THAT SWITCHED ITSELF OFF AND IS SWITCHED ON AGAIN GOES ON
 * WHERE IT WAS. The time stays, or the issues made while it was stopped would be lost without anybody having chosen that.
 */
export function enabledAtAfter(before: (Switch & { pausedItself?: boolean }) | null, enabled: boolean, now: number): Date | null {
  const kept = before ? switchedOnAt(before) : null;
  if (!enabled || before?.enabled) return kept;
  return before?.pausedItself === true && kept !== null ? kept : new Date(now);
}

/**
 * When the workflow was last switched on; null when it never was. A workflow that is on without a time was switched on by a
 * server that did not keep one yet, while a newer one started: its last change is that switch, as the migration reads it.
 */
export function switchedOnAt(workflow: Switch): Date | null {
  return workflow.enabledAt ?? (workflow.enabled ? workflow.updatedAt : null);
}

/** A tracker writes the second an issue was made in, so the second of the switch itself counts as after it. */
const wholeSecond = (at: Date): number => Math.floor(at.getTime() / 1_000) * 1_000;

/** Which issues are new enough for a run's find. `after` is null when the workflow never was switched on: none is. */
export interface EnabledWindow {
  after: number | null;
  /** The same for a tracker's query; null when none is to be asked. */
  query: IssueQuery["createdAfter"];
}

export function enabledWindow(workflow: Switch | null, now: number): EnabledWindow {
  const at = workflow ? switchedOnAt(workflow) : null;
  if (at === null) return { after: null, query: null };
  const after = wholeSecond(at);
  return { after, query: { at: new Date(after), minutesAgo: Math.max(0, Math.ceil((now - after) / 60_000)) + 1 } };
}
