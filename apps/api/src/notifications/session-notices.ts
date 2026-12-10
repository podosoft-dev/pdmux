import type { AgentUsage, MuxSession } from "@pdmux/protocol";
import type { PdmuxNotices } from "./pdmux-notices";

export interface NoticeHost {
  id: string;
  label: string;
}

export interface SessionNoticeOptions {
  /** Used percent at or above which a usage window is reported once per reset; 0 turns it off. */
  usagePct: number;
  now?: () => number;
}

interface SessionMark {
  /** The session engine's id for this name: tmux's `$N` or the native session's UUID. */
  key: string | null;
  /** When the current waiting period began, or null while the session is not waiting. */
  waitingSince: number | null;
  seenAt: number;
}

/** A session that drops out of the beats is remembered this long, so a restart that took one beat still reads as a restart. */
const FORGET_AFTER_MS = 10 * 60_000;
/**
 * A waiting session first seen after this process started is reported only when its
 * wait began this recently. Otherwise an API restart would send one notice for every
 * session that has been waiting for hours, which somebody already knew about.
 */
const FIRST_SIGHT_MS = 5 * 60_000;

function sessionKeyOf(session: MuxSession): string | null {
  return session.sessionId ?? session.tmuxId ?? null;
}

function usedPercent(window: AgentUsage["windows"][number]): number | null {
  if (window.usedPct !== null) return window.usedPct;
  if (window.remainingPct !== null) return 100 - window.remainingPct;
  return null;
}

/**
 * Turns a host's heartbeats into the session events: `session.waiting` once per waiting
 * period, `session.restarted` when a session name comes back under a new engine id (the
 * old shell and whatever ran in it are gone), and `usage.threshold` once per usage
 * window and reset.
 *
 * Kept in this process's memory, like the automation slots' owner of record: the API
 * runs as one replica. A restart forgets what it saw, which costs at most one repeated
 * usage notice — never a storm of waiting notices (see FIRST_SIGHT_MS) and never a false
 * restart, because a first sight has nothing to compare with.
 */
export class SessionNotices {
  private readonly sessions = new Map<string, Map<string, SessionMark>>();
  /** Usage windows already reported, with when that report stops counting (the reset, or never). */
  private readonly usage = new Map<string, number | null>();
  private readonly now: () => number;

  constructor(private readonly notices: Pick<PdmuxNotices, "emit">, private readonly options: SessionNoticeOptions) {
    this.now = options.now ?? Date.now;
  }

  async noteHeartbeat(host: NoticeHost, sessions: readonly MuxSession[], usage: readonly AgentUsage[]): Promise<void> {
    await this.noteSessions(host, sessions);
    await this.noteUsage(host, usage);
  }

  /** Forgets a host, when it is removed. */
  forget(hostId: string): void {
    this.sessions.delete(hostId);
    for (const key of [...this.usage.keys()]) if (key.startsWith(`${hostId}\u0000`)) this.usage.delete(key);
  }

  private async noteSessions(host: NoticeHost, sessions: readonly MuxSession[]): Promise<void> {
    const now = this.now();
    let marks = this.sessions.get(host.id);
    if (!marks) {
      marks = new Map();
      this.sessions.set(host.id, marks);
    }
    for (const session of sessions) {
      const previous = marks.get(session.name);
      const key = sessionKeyOf(session);
      if (previous?.key && key && previous.key !== key) {
        await this.notices.emit({
          event: "session.restarted",
          title: `Session ${session.name} restarted on ${host.label}`,
          message: `The session ${session.name} on ${host.label} was started again. Programs that ran in it have ended.`,
          path: "/terminals",
          dedupeKey: `session.restarted:${host.id}:${session.name}:${key}`,
        });
      }
      const waiting = session.activity?.state === "waiting";
      let waitingSince: number | null = null;
      if (waiting) {
        const reported = session.activity?.since !== undefined ? session.activity.since * 1000 : null;
        // An agent that does not say when the wait began: the first beat that showed it.
        waitingSince = reported ?? (previous?.waitingSince ?? now);
        const newPeriod = previous?.waitingSince !== waitingSince || previous?.key !== key;
        const known = previous !== undefined && previous.key === key;
        if (newPeriod && (known || now - waitingSince <= FIRST_SIGHT_MS)) {
          const program = session.activity?.program ?? session.activity?.profile ?? "A program";
          await this.notices.emit({
            event: "session.waiting",
            title: `${session.name} on ${host.label} is waiting for you`,
            message: `${program} in the session ${session.name} on ${host.label} asked a question and is waiting for an answer.`,
            path: "/terminals",
            dedupeKey: `session.waiting:${host.id}:${key ?? session.name}:${waitingSince}`,
          });
        }
      }
      marks.set(session.name, { key, waitingSince, seenAt: now });
    }
    for (const [name, mark] of marks) {
      if (now - mark.seenAt > FORGET_AFTER_MS) marks.delete(name);
    }
  }

  private async noteUsage(host: NoticeHost, usage: readonly AgentUsage[]): Promise<void> {
    const threshold = this.options.usagePct;
    if (threshold <= 0) return;
    const now = this.now();
    for (const [key, until] of this.usage) {
      if (until !== null && until <= now) this.usage.delete(key);
    }
    for (const entry of usage) {
      for (const window of entry.windows) {
        const used = usedPercent(window);
        if (used === null) continue;
        const resetsAt = window.resetsAt !== null ? window.resetsAt * 1000 : null;
        const id = [host.id, entry.provider, entry.account ?? "", window.key].join("\u0000");
        if (used < threshold) {
          // Below the line again without a reset time: the next crossing is news.
          if (resetsAt === null) this.usage.delete(id);
          continue;
        }
        if (this.usage.has(id)) continue;
        this.usage.set(id, resetsAt);
        const account = entry.account ? ` (${entry.account})` : "";
        const label = window.label ?? window.key;
        const resets = resetsAt !== null ? ` It resets at ${new Date(resetsAt).toISOString()}.` : "";
        await this.notices.emit({
          event: "usage.threshold",
          severity: used >= 100 ? "critical" : "warning",
          title: `${entry.provider}${account} on ${host.label} has used ${Math.round(used)}% of its ${label} limit`,
          message: `${entry.provider}${account} on ${host.label} has used ${Math.round(used)}% of its ${label} window (alert at ${threshold}%).${resets}`,
          path: "/terminals",
          dedupeKey: `usage.threshold:${id.replaceAll("\u0000", ":")}:${resetsAt ?? "open"}`,
        });
      }
    }
  }
}
