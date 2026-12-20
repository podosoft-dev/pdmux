import type { MuxSession } from "@pdmux/protocol";

/**
 * The most sessions a heartbeat carries (`heartbeat.sessions` in `@pdmux/protocol`). A list
 * at the cap may have been cut, so it proves nothing about which sessions ended.
 */
export const HEARTBEAT_SESSIONS_MAX = 256;

/** How long a host has to report no tmux session at all before what was switched off for one of them is forgotten. */
export const OFF_KEPT_MS = 24 * 60 * 60_000;

/**
 * When an off outlives its tmux session no longer.
 *
 * ⚠ A REPORT WITHOUT ANY TMUX SESSION IS NO PROOF THAT THEY ENDED. The agent sends the same one while the tmux program is
 * missing for a moment, as a package upgrade leaves it, and when the socket's file is gone: the sessions live on, and the
 * next report has them again. An on that is lost by that is asked for again. An off that is lost opens a session
 * somebody closed, because on is the default. So an off goes
 *
 * - with the first report that names another tmux session of the host and not this one: that list was read; or
 * - after a day of reports without any.
 *
 * The price is on the safe side: where tmux restarts and numbers its first session as one that was off, that one is off too,
 * until it ends or somebody switches it on.
 *
 * ⚠ THIS IS THE PLACE FOR `MuxSession.createdAt` (`tmuxCreatedAt` in `same-session.ts`). Once a report says when tmux made a
 * session and a choice keeps that time, another time under the same number is the proof this has to do without.
 *
 * What it remembers goes with the process; the day then starts over, and an off is kept longer, never shorter.
 */
export class OffLife {
  /** Since when each host has reported no tmux session, by the server's clock. */
  private readonly without = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  /** Whether the tmux sessions `sessions` does not name have ended for what was switched off as well. */
  over(hostId: string, sessions: readonly MuxSession[]): boolean {
    // A list at the report's limit may have been cut, so it says nothing of what it leaves out.
    if (sessions.length >= HEARTBEAT_SESSIONS_MAX) return false;
    if (sessions.some((session) => session.backend !== "native" && session.tmuxId)) {
      this.without.delete(hostId);
      return true;
    }
    const since = this.without.get(hostId) ?? this.now();
    this.without.set(hostId, since);
    return this.now() - since >= OFF_KEPT_MS;
  }
}
