/**
 * A command step that waits to look again: the command said "not ready yet" with an exit code its author named, and the
 * step runs it again every so often until it says otherwise or the time is over.
 *
 * ⚠ THIS IS WAITING, NOT FAILING. Between two looks the step keeps the last one's output and may keep a code, as
 * `HOST_OFFLINE` while its host is away; neither is what went wrong, so no page draws them as an error. `nextAt` is
 * what says it: the server gives it only between two looks, never while the command runs or after the step ended.
 */
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { formatFlowClock, formatFlowDateTime, sameFlowDay } from "./time";
import type { WorkflowStepView } from "./types";

type Copy = Messages["workflows"];
type PendingStep = Pick<WorkflowStepView, "status"> & Partial<Pick<WorkflowStepView, "pending" | "code">>;

const AWAY: ReadonlySet<string> = new Set(["HOST_OFFLINE"]);
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** The step stands between two looks. */
export function waitsToLookAgain(step: PendingStep | undefined): boolean {
  return step?.pending != null && step.pending.nextAt !== null && UNDER_WAY.has(step.status);
}

/** A time of day, with its date when that is another day than today's: a step may wait for a week. */
function when(at: string, now: number, locale: string): string {
  return sameFlowDay(at, new Date(now).toISOString(), locale) ? formatFlowClock(at, locale) : formatFlowDateTime(at, locale);
}

/**
 * What the pages say of it, in short parts: how often it looked, when it looks next, until when it waits. Empty for a
 * step that never waited so. Once it ended, what is left to say is how often it was not ready and when it last was not.
 */
export function pendingParts(step: PendingStep, now: number, copy: Copy, locale: string): string[] {
  const { pending } = step;
  if (!pending) return [];
  const words = copy.runView.pending;
  const looked = pending.calls === 0 ? words.none : pending.calls === 1 ? words.once : fmt(words.looked, { count: pending.calls });
  const last = pending.lastAt === null ? [] : [fmt(words.last, { time: when(pending.lastAt, now, locale) })];
  // Of a step that ended only the answers that kept it waiting are counted, not the one it ended with.
  if (!UNDER_WAY.has(step.status)) return [pending.calls === 1 ? words.waitedOnce : fmt(words.waited, { count: pending.calls }), ...last];
  const next = pending.nextAt === null ? [] : [Date.parse(pending.nextAt) <= now ? words.soon : fmt(words.next, { time: when(pending.nextAt, now, locale) })];
  return [looked, ...next, fmt(words.until, { time: when(pending.until, now, locale) })];
}

/** The same for a line that has little room: how often it looked and when it looks next; null unless it waits to. */
export function pendingShort(step: PendingStep, now: number, copy: Copy, locale: string): string | null {
  return waitsToLookAgain(step) ? pendingParts(step, now, copy, locale).slice(0, 2).join(", ") : null;
}

/** Its host is away, in a sentence that says the step keeps trying; null otherwise. */
export function pendingAway(step: PendingStep, copy: Copy): string | null {
  return waitsToLookAgain(step) && step.code != null && AWAY.has(step.code) ? copy.runView.pending.away : null;
}
