/**
 * The last request a run sent to a session: what a later `agent.wait` counts the CLI's turn from, and what an `agent.stop`
 * wants a report from after, before it ends the CLI (`docs/WORKFLOWS.md` §3.2, §3.17).
 */
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { WorkflowStep } from "./workflow.entity";

/**
 * A request the turn answers to: when it was sent (`sentAt`) and when its step finished (`doneAt`), in milliseconds on the
 * server's clock. `askId`, the question an answer was pressed for (`agent.answer`, the desk).
 *
 * `failed`: its step failed after that, so nobody can say whether the CLI took it. ⚠ WHAT IT FOUND IS NOT HELD TO `sentAt`: a
 * CLI that never got the text stays idle since before it. A report the server received after the step's end says which.
 */
export type TurnSend = { sentAt: number; doneAt: number; askId?: string | undefined; failed?: true };

export function laterSend(a: TurnSend | null, b: TurnSend | null): TurnSend | null {
  if (!a) return b;
  if (!b) return a;
  return b.sentAt > a.sentAt ? b : a;
}

/** Steps that type into a session, as a later step in it must know of them: also one that failed, and one a person passed over. */
export const SENDS_FROM: readonly WorkflowStep["status"][] = ["succeeded", "failed", "skipped"];

type Request = Pick<SessionDispatch, "hostId" | "sessionKey" | "status" | "sentAt">;
type Sent = Pick<WorkflowStep, "nodeType" | "status" | "output" | "finishedAt">;

/**
 * What `step` sent to the session, or null when it sent nothing there. A step recorded before steps named their session counts
 * for its host. `request`, the last request of a step that failed (null when it has none, or none that may have typed): such a
 * step need not say in its output that something went out.
 */
export function stepSend(step: Sent, sessionKey: string, request: Request | null): TurnSend | null {
  const { output } = step;
  if (typeof output?.sessionKey === "string" && output.sessionKey !== sessionKey) return null;
  const times = [typeof output?.sentAt === "string" ? Date.parse(output.sentAt) : Number.NaN, request && request.sessionKey === sessionKey ? (request.sentAt?.getTime() ?? Number.NaN) : Number.NaN];
  const at = Math.max(...times.filter(Number.isFinite));
  if (!Number.isFinite(at)) return null;
  const answered = step.nodeType === "agent.answer" && typeof output?.answeredAsk === "string" ? { askId: output.answeredAsk } : {};
  return { sentAt: at, doneAt: Math.max(at, step.finishedAt?.getTime() ?? at), ...answered, ...(step.status === "succeeded" ? {} : { failed: true as const }) };
}
