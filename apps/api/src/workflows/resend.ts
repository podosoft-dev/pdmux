/**
 * A prompt the host's agent refused because the CLI had begun to work again by itself, right after this
 * run waited for its turn to end (WORKFLOWS.md §3.6.3).
 *
 * A wait ends on what the last heartbeat said, and the agent looks at the session once more before it
 * types: a subagent's tool call, or a result that woke the CLI, fits in between. The refusal comes
 * before the first byte (`NOT_READY`), so the step lets go of the request, waits for the CLI to be idle
 * again and sends once more.
 *
 * ⚠ ONLY FOR A SESSION THIS RUN WAITED FOR, AND ONLY WHEN IT IS BUSY. Anywhere else busy means somebody
 * else is at work there; a question or a draft in the box waits for a person; and a person who typed has
 * the session.
 *
 * ⚠ ONE MORE, KEPT ON THE ROW. `Resend` stands on the step's output from the write that lets go of the
 * refused request until a prompt is delivered, so a server that restarts in between finds that the next
 * send is the second, and a second refusal fails the step.
 */
import { backgroundLeft, WAIT_BACKGROUND, WAIT_BACKGROUND_DEFAULT, type WaitBackground } from "@pdmux/core";
import type { MuxActivity } from "@pdmux/protocol";

import type { HostClock } from "../hosts/host-clock";

/**
 * How long after the refusal a heartbeat must have arrived to be believed. The agent looks at a session
 * every few seconds and reports what it saw last (5 s by default), so one that arrives sooner may still
 * show the idle prompt from before the CLI woke.
 */
export const RESEND_SETTLE_MS = 10_000;

/** What a step keeps while it waits to send a refused prompt again. Times are the server's, in milliseconds. */
export interface Resend {
  /** What the agent said, for the failure at the time limit. */
  message: string;
  /** When the server read the refusal. */
  refusedAt: number;
  /** When the wait this prompt follows ended: a person who typed after it has the session. */
  waitedAt: number;
  /** What that wait waited for beside the turn (`waitBackground`). */
  wait: WaitBackground;
}

/** The end of a turn this run waited for in the session the prompt goes to. */
export type WaitedTurn = Pick<Resend, "waitedAt" | "wait">;

export function resendOf(output: Record<string, unknown> | null | undefined): Resend | null {
  const saved = output?.resend;
  if (saved === null || typeof saved !== "object") return null;
  const { message, refusedAt, waitedAt, wait } = saved as Record<string, unknown>;
  if (typeof refusedAt !== "number" || typeof waitedAt !== "number") return null;
  return { message: typeof message === "string" ? message : "", refusedAt, waitedAt, wait: WAIT_BACKGROUND.find((value) => value === wait) ?? WAIT_BACKGROUND_DEFAULT };
}

/** The mark alone, for an output that is written anew while the step still waits or sends. */
export function resendMark(output: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return resendOf(output) ? { resend: output?.resend } : {};
}

/** Whether the agent refused a prompt, before its first byte, because the CLI works. */
export function refusedBusy(row: { status: string; code: string | null; activity: Pick<MuxActivity, "state"> | null }): boolean {
  return row.status === "refused" && row.code === "NOT_READY" && row.activity?.state === "busy";
}

/** What to do with the prompt now: send it, look at the next heartbeat, or stop for the reason given. */
export type ResendLook = "send" | "wait" | "not-ready" | "exited";

/** `clock`: the host's, which a person's typing is reported by; every other time here is the server's. */
export function resendLook(resend: Resend, activity: MuxActivity | undefined, receivedAt: number | null, deadline: number, now: number, clock: HostClock): ResendLook {
  // The agent reports whole seconds: a key typed in the second the wait ended counts as after it.
  if (activity?.humanInputAt !== undefined && (activity.humanInputAt + 1) * 1000 > clock.toHost(resend.waitedAt)) return "not-ready";
  if (now >= deadline) return "not-ready";
  if (!activity || receivedAt === null || receivedAt < resend.refusedAt + RESEND_SETTLE_MS) return "wait";
  if (activity.state === "shell") return "exited";
  return activity.state === "idle" && backgroundLeft(activity, resend.wait) === 0 ? "send" : "wait";
}
