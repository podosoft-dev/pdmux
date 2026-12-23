import type { MuxActivity } from "@pdmux/protocol";
import { backgroundLeft } from "@pdmux/core";

import type { HostView } from "../hosts/host-view";
import type { HostSession, HostSessionAutomation } from "../terminal/session-renames";

/**
 * Which sessions may be taken by something that was not told which one: a workflow's `session.pick` and MCP's
 * `session_find_free`.
 *
 * ⚠ ONLY FOR A CHOICE. Input that names its session (a dispatch, a lease, a wake) follows the session's switches alone
 * (`session-switches.ts`). Those are on by default, so here the default is not enough: every person's conversation
 * would be one a workflow pastes its work into.
 */
export interface PoolAsk {
  want: "idle" | "shell";
  /** Only sessions that run this AI CLI. */
  profile?: string | null;
  /** The asker holds the session's lease, so the lease the view shows is its own. */
  held?: boolean;
  /** Exclude shells whose permission comes only from the organization default. */
  chosenOnly?: boolean;
  /**
   * The key of the one session the asker has just opened itself. ⚠ FOR THAT SESSION ONLY, and only the ten minutes: it is still
   * refused once somebody has it open or typed in it.
   */
  opened?: string;
}

export type FreeHostSession = HostSession & { activity: MuxActivity; automation: HostSessionAutomation };

/** How long a shell nobody switched on must have been left alone: more than this. */
export const SHELL_LEFT_ALONE_SEC = 10 * 60;

/**
 * Whether the host's agent clears what is typed at a shell's prompt before it starts something there, and refuses where
 * it cannot tell that it did.
 *
 * ⚠ ONE THAT DOES NOT SAY IT DOES NOT DO IT (an agent before `hello.terminal.startClearsLine`). Nothing tells an empty
 * prompt there from one with half a command on it: the command a run starts would be typed behind it and run with it.
 */
export function clearsTypedLine(view: Pick<HostView, "terminal">): boolean {
  return view.terminal?.startClearsLine === true;
}

/** Why a session is not one to choose, in the order the rule asks. `state`: it is in another state, or in none the agent could judge. */
export type SessionRefusal = "automation-off" | "held" | "pending" | "state" | "background" | "other-program" | "not-offered";

/**
 * Why a session of `view` may not be chosen; null when it is free.
 *
 * ⚠ FREE MEANS ALL FIVE: automated input is on for it, nobody holds it, nothing waits for it, the agent judged it to be
 * in the state asked for, and it is offered. Offered is a session that was switched on by itself, by a person or by a key
 * that named it (a key that may switch a session on may as well send into it); one that is on only by the
 * default is offered where its host clears a shell's line (`clearsTypedLine`) and it is left alone (`leftAlone`).
 * A session the agent could not judge is never free.
 *
 * ⚠ THE ONE RULE. `freeSessions` is the sessions this has nothing against, and what a run says of those it did not take
 * (`pick-look.ts`) is its answer: with a second copy the page would go on giving a reason that no longer holds.
 */
export function whyNotFree(view: Pick<HostView, "reportedAt" | "terminal">, session: HostSession, ask: PoolAsk): SessionRefusal | null {
  const { automation, activity } = session;
  if (!automation?.enabled) return "automation-off";
  if (automation.lease && !ask.held) return "held";
  if (automation.pending) return "pending";
  if (activity?.state !== ask.want) return "state";
  // Its subagents still work: the CLI goes on by itself with what they bring back.
  if (backgroundLeft(activity, "agents") > 0) return "background";
  if (ask.profile && activity.profile !== ask.profile) return "other-program";
  const offered = automation.enabledFrom === "session" || (!ask.chosenOnly && clearsTypedLine(view) && leftAlone(session, activity, view.reportedAt, ask.opened));
  return offered ? null : "not-offered";
}

/** The sessions of one host that are free to be chosen (`whyNotFree`). */
export function freeSessions(view: Pick<HostView, "sessions" | "reportedAt" | "terminal">, ask: PoolAsk): FreeHostSession[] {
  return view.sessions.filter((session): session is FreeHostSession => whyNotFree(view, session, ask) === null);
}

/** For a sort: a session that was switched on by itself comes before one that is on by the default. */
export function chosenFirst(a: { session: HostSession }, b: { session: HostSession }): number {
  return Number(b.session.automation?.enabledFrom === "session") - Number(a.session.automation?.enabledFrom === "session");
}

/**
 * Whether a session that is on only by the organization's default is there for others: a shell nobody has open and
 * nothing happened in for a while. A conversation with an AI CLI is somebody's until it is switched on by itself.
 *
 * ⚠ THE TIMES ARE THE HOST'S, AND SO IS "NOW" (`reportedAt`): by the server's clock, a shell opened a moment ago on a host
 * whose clock is behind would look long unused. A time that is not known is not long ago.
 *
 * ⚠ A NATIVE SESSION THAT DOES NOT SAY WHEN IT WAS CREATED RUNS IN AN OLDER ENGINE, whatever its agent is, and an engine
 * stays until its last session ends. Some of them clear no line, and every start there is refused: it would be picked and
 * fail again with each run.
 */
function leftAlone(session: HostSession, activity: MuxActivity, reportedAt: number | null | undefined, opened?: string): boolean {
  if (activity.state !== "shell" || session.attached > 0) return false;
  if (session.backend === "native" && session.createdAt === undefined) return false;
  if (opened !== undefined && session.backend === "native" && session.sessionId === opened) return !typedIn(session);
  if (activity.since === undefined || typeof reportedAt !== "number") return false;
  return reportedAt - Math.max(activity.since, activity.lastOutputAt ?? 0, activity.humanInputAt ?? 0) > SHELL_LEFT_ALONE_SEC;
}

/** Whether a person ever typed in the session or answered its CLI there, as its host reports it. Input pdmux sent is neither. */
export function typedIn({ activity }: Pick<HostSession, "activity">): boolean {
  return activity?.humanInputAt !== undefined || activity?.humanAnswerAt !== undefined;
}
