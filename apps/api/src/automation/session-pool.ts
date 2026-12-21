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

/**
 * The sessions of one host that are free to be chosen.
 *
 * ⚠ FREE MEANS ALL FIVE: automated input is on for it, nobody holds it, nothing waits for it, the agent judged it to be
 * in the state asked for, and it is offered. Offered is a session that was switched on by itself, by a person or by a key
 * that named it (a key that may switch a session on may as well send into it); one that is on only by the
 * default is offered where its host clears a shell's line (`clearsTypedLine`) and it is left alone (`leftAlone`).
 * A session the agent could not judge is never free.
 */
export function freeSessions(view: Pick<HostView, "sessions" | "reportedAt" | "terminal">, ask: PoolAsk): FreeHostSession[] {
  return view.sessions.filter((session): session is FreeHostSession => {
    const { automation, activity } = session;
    if (!automation?.enabled || (automation.lease && !ask.held) || automation.pending || !activity) return false;
    if (activity.state !== ask.want) return false;
    // Its subagents still work: the CLI goes on by itself with what they bring back.
    if (backgroundLeft(activity, "agents") > 0) return false;
    if (ask.profile && activity.profile !== ask.profile) return false;
    return automation.enabledFrom === "session" || (clearsTypedLine(view) && leftAlone(session, activity, view.reportedAt));
  });
}

/** For a sort: a session that was switched on by itself comes before one that is on by the default. */
export function chosenFirst(a: { session: FreeHostSession }, b: { session: FreeHostSession }): number {
  return Number(b.session.automation.enabledFrom === "session") - Number(a.session.automation.enabledFrom === "session");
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
function leftAlone(session: HostSession, activity: MuxActivity, reportedAt: number | null | undefined): boolean {
  if (activity.state !== "shell" || session.attached > 0) return false;
  if (session.backend === "native" && session.createdAt === undefined) return false;
  if (activity.since === undefined || typeof reportedAt !== "number") return false;
  return reportedAt - Math.max(activity.since, activity.lastOutputAt ?? 0, activity.humanInputAt ?? 0) > SHELL_LEFT_ALONE_SEC;
}
