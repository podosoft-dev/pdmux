import type { MuxSession } from "@pdmux/protocol";

/**
 * The most sessions a heartbeat carries (`heartbeat.sessions` in `@pdmux/protocol`). A list
 * at the cap may have been cut, so it proves nothing about which sessions ended.
 */
export const HEARTBEAT_SESSIONS_MAX = 256;

/** How long a host has to report no tmux session at all before what was switched off for one of them is forgotten. */
export const OFF_KEPT_MS = 24 * 60 * 60_000;

/**
 * What a host's reports say of the tmux sessions they do not name: `read`, they ended, because the list was read; `long`, none
 * has been reported for a day; null, they may live on.
 */
export type TmuxEnd = "read" | "long" | null;

/**
 * When an off outlives its tmux session no longer.
 *
 * ⚠ A REPORT WITHOUT ANY TMUX SESSION IS NO PROOF THAT THEY ENDED. The agent sends the same one while the tmux program is
 * missing for a moment, as a package upgrade leaves it, and when the socket's file is gone: the sessions live on, and the
 * next report has them again. An on that is lost by that is asked for again. An off that is lost opens a session
 * somebody closed, because on is the default. So an off goes
 *
 * - with the first report that says that the number is another session's: tmux made it at another time (`anotherSession`);
 * - with the first report that names another tmux session of the host and not this one: that list was read; or
 * - where it is not known when its session was made, after a day of reports without any.
 *
 * ⚠ WITHOUT THE TIME THE PRICE IS ON THE SAFE SIDE (an older agent): where tmux restarts and numbers its first session as one
 * that was off, that one is off too, until it ends or somebody switches it on. A choice made before the host said the time
 * gets it from the first report that does (`SessionSwitches.forgetEndedTmux`).
 *
 * What it remembers goes with the process; the day then starts over, and an off is kept longer, never shorter.
 */
export class OffLife {
  /** Since when each host has reported no tmux session, by the server's clock. */
  private readonly without = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  /** What became of the tmux sessions that `sessions` does not name, for what was switched off. */
  over(hostId: string, sessions: readonly MuxSession[]): TmuxEnd {
    // A list at the report's limit may have been cut, so it says nothing of what it leaves out.
    if (sessions.length >= HEARTBEAT_SESSIONS_MAX) return null;
    if (sessions.some((session) => session.backend !== "native" && session.tmuxId)) {
      this.without.delete(hostId);
      return "read";
    }
    const since = this.without.get(hostId) ?? this.now();
    this.without.set(hostId, since);
    return this.now() - since >= OFF_KEPT_MS ? "long" : null;
  }
}
