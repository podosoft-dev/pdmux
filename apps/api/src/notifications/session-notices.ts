import type { AgentUsage, MuxSession } from "@pdmux/protocol";
import { ProductLogger } from "../logging/product-logger";
import type { NoticeLedger } from "./notice-ledger";
import { sessionSubject, usageSubject } from "./notice-subject";
import { fill, noticeText, resetsIn } from "./notice-copy";
import type { PdmuxNotices } from "./pdmux-notices";

export interface NoticeHost {
  id: string;
  label: string;
  /** The host's fleet; a notice without it is not offered to workflows. */
  organizationId?: string;
}

export interface SessionNoticeOptions {
  /** Used percent at or above which a usage window is reported once per reset; 0 turns it off. */
  usagePct: number;
  /** Where earlier processes' usage notices are looked up; without it a restart reports them again. */
  ledger?: NoticeLedger;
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
 * runs as one replica. A restart forgets what it saw. That never costs a storm of waiting
 * notices (see FIRST_SIGHT_MS) or a false restart, because a first sight has nothing to
 * compare with. Usage windows outlive a restart, though, so a window this process first
 * sees over the line is looked up in the notifier's delivery log (`NoticeLedger`) by its
 * dedupe key before it is reported. A window this process saw under the line needs no
 * lookup: its next crossing is news, which is how a window without a reset time re-arms.
 * A lookup that fails sends the notice — a repeat is better than a silent miss.
 */
export class SessionNotices {
  private readonly sessions = new Map<string, Map<string, SessionMark>>();
  /** Usage windows already reported, with when that report stops counting (the reset, or never). */
  private readonly usage = new Map<string, number | null>();
  /** Usage windows this process saw under the line: their next crossing is reported without a lookup. */
  private readonly armed = new Set<string>();
  private readonly logger = new ProductLogger(SessionNotices.name);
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
    for (const key of [...this.armed]) if (key.startsWith(`${hostId}\u0000`)) this.armed.delete(key);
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
        const names = { session: session.name, host: host.label };
        await this.notices.emit({
          event: "session.restarted",
          ...noticeText((copy) => ({ title: fill(copy.session.restarted.title, names), message: fill(copy.session.restarted.message, names) })),
          path: "/terminals",
          dedupeKey: `session.restarted:${host.id}:${session.name}:${key}`,
          ...sessionSubject(host, session),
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
          const program = session.activity?.program ?? session.activity?.profile;
          const names = { session: session.name, host: host.label, ...(program ? { program } : {}) };
          await this.notices.emit({
            event: "session.waiting",
            ...noticeText(({ session: { waiting } }) => ({
              title: fill(waiting.title, names),
              message: fill(program ? waiting.message : waiting.messageAnyProgram, names),
            })),
            path: "/terminals",
            dedupeKey: `session.waiting:${host.id}:${key ?? session.name}:${waitingSince}`,
            ...sessionSubject(host, session),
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
          this.armed.add(id);
          continue;
        }
        if (this.usage.has(id)) continue;
        // Marked before the lookup, so a beat that arrives meanwhile does not ask twice.
        this.usage.set(id, resetsAt);
        const dedupeKey = `usage.threshold:${id.replaceAll("\u0000", ":")}:${resetsAt ?? "open"}`;
        const firstSight = !this.armed.delete(id);
        if (firstSight && await this.reportedBefore(dedupeKey)) continue;
        const values = {
          agent: entry.account ? `${entry.provider} (${entry.account})` : entry.provider,
          host: host.label,
          percent: Math.round(used),
          window: window.label ?? window.key,
          threshold,
        };
        await this.notices.emit({
          event: "usage.threshold",
          severity: used >= 100 ? "critical" : "warning",
          // A span rather than a clock time: the reader's time zone is not known here.
          ...noticeText((copy) => ({
            title: fill(copy.usage.threshold.title, values),
            message: [fill(copy.usage.threshold.message, values), ...(resetsAt !== null ? [resetsIn(resetsAt - now, copy)] : [])].join(" "),
          })),
          path: "/terminals",
          dedupeKey,
          ...usageSubject(host, { provider: entry.provider, account: entry.account, window: values.window, usedPct: used, resetsAt }),
        });
      }
    }
  }

  private async reportedBefore(dedupeKey: string): Promise<boolean> {
    if (!this.options.ledger) return false;
    try {
      return await this.options.ledger.recorded(dedupeKey);
    } catch (error: unknown) {
      this.logger.warn(`Read notice ledger failed key=${dedupeKey}, sending: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
