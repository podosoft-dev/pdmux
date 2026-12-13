import { SESSION_NOTICE_CAPS, sessionNoticeSchema, type MuxSession, type SessionNotice } from "@pdmux/protocol";
import { ProductLogger } from "../logging/product-logger";
import { fill, NOTICE_COPY, NOTICE_LOCALES, type NoticeLocale, type NoticeText } from "./notice-copy";
import type { PdmuxNotices } from "./pdmux-notices";
import { sessionTarget } from "./notice-subject";
import type { NoticeHost } from "./session-notices";

export const PROGRAM_NOTICES_PER_BEAT = SESSION_NOTICE_CAPS.maxPerHeartbeat;
export const PROGRAM_TITLE_MAX = SESSION_NOTICE_CAPS.titleMaxChars;
export const PROGRAM_BODY_MAX = SESSION_NOTICE_CAPS.bodyMaxChars;
/** One noisy program must not flood the feed: at most this many items per session per minute. */
export const PROGRAM_NOTICES_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60_000;
/** Delivery is at least once; remembered keys (per process) to drop a repeat. */
const SEEN_MAX = 2_000;
/** Sessions remembered per host after they leave the heartbeat, newest kept. */
const REMEMBERED_PER_HOST = 256;

/**
 * The program's text as plain text: control characters (C0, DEL, C1) and the bidirectional
 * overrides that can disguise a line become spaces, runs of space collapse, and it is capped.
 * Applied again here although the agent does the same: the API does not trust the wire.
 */
export function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...cleaned].slice(0, max).join("");
}

/**
 * `heartbeat.notices` (`SessionNotice`), each entry checked against the contract on its own: an
 * invalid one is dropped and the rest kept, at most 16. The ingest has already parsed the
 * heartbeat; this keeps the detector safe for any other caller.
 */
export function readProgramNotices(value: unknown): SessionNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: SessionNotice[] = [];
  for (const entry of value.slice(0, PROGRAM_NOTICES_PER_BEAT)) {
    const parsed = sessionNoticeSchema.safeParse(entry);
    if (parsed.success) notices.push(parsed.data);
  }
  return notices;
}

/**
 * Turns the program-raised notices in a heartbeat into `session.notification` feed items.
 * Personal only (`PERSONAL_ONLY_KINDS`): `PdmuxNotices.emit` never hands them to the notifier.
 *
 * The title and body are the program's own words, shown as they are in every language; an
 * empty title is the session's name, and a notice with no text at all (a bell) gets a
 * catalog sentence.
 */
export class ProgramNotices {
  private readonly seen = new Set<string>();
  /** Per host and session: the start of the current minute and how many went out in it. */
  private readonly rate = new Map<string, { since: number; count: number }>();
  /**
   * Per host, the sessions the API last saw by key. "make; notify; exit" is the case people want
   * most: the notice arrives in the beat after the session left, and still names it.
   */
  private readonly known = new Map<string, Map<string, MuxSession>>();
  private droppedCount = 0;
  private readonly logger = new ProductLogger(ProgramNotices.name);
  private readonly now: () => number;

  constructor(private readonly notices: Pick<PdmuxNotices, "emit">, now?: () => number) {
    this.now = now ?? Date.now;
  }

  /** Notices dropped by the rate cap since this process started. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Every beat, with or without notices: the sessions it lists are remembered by key. */
  async note(host: NoticeHost, sessions: readonly MuxSession[], raw: unknown): Promise<void> {
    const byKey = this.rememberSessions(host.id, sessions);
    const notices = readProgramNotices(raw);
    for (const notice of notices) {
      // A session that already ended keeps the name the API last knew; one it never knew has none.
      const session = byKey.get(notice.session) ?? null;
      const title = plainText(notice.title, PROGRAM_TITLE_MAX);
      const body = plainText(notice.body, PROGRAM_BODY_MAX);
      const seenKey = [host.id, notice.session, notice.at, notice.source, title, body].join("\u0000");
      if (this.seen.has(seenKey)) continue;
      this.remember(seenKey);
      if (!this.allow(`${host.id}\u0000${notice.session}`)) {
        this.droppedCount += 1;
        if (this.droppedCount % 100 === 1) this.logger.warn(`Drop program notices over the rate cap host=${host.id} dropped=${this.droppedCount}`);
        continue;
      }
      const text = (locale: NoticeLocale): NoticeText => {
        const copy = NOTICE_COPY[locale].session.notification;
        const bell = notice.source === "bell";
        if (!session) {
          // Nothing known of the session: the host's name is the title.
          return { title: title || host.label, message: body || (title ? "" : fill(bell ? copy.bellEnded : copy.messageEnded, { host: host.label })) };
        }
        return { title: title || session.name, message: body || (title ? "" : fill(bell ? copy.bell : copy.message, { session: session.name, host: host.label })) };
      };
      const localized = Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, text(locale)])) as Record<NoticeLocale, NoticeText>;
      // A session it never knew has no pane to open: the notice opens the terminals.
      const target = session ? sessionTarget(host, session) : sessionTarget(host, { name: "" });
      if (!target.personal) continue;
      if (!session) target.personal.session = null;
      await this.notices.emit({
        event: "session.notification",
        ...localized.en,
        localized,
        path: "/terminals",
        personal: { ...target.personal, source: notice.source },
      });
    }
  }

  private rememberSessions(hostId: string, sessions: readonly MuxSession[]): Map<string, MuxSession> {
    const known = this.known.get(hostId) ?? new Map<string, MuxSession>();
    for (const session of sessions) {
      for (const key of [session.sessionId, session.tmuxId]) {
        if (!key) continue;
        known.delete(key);
        known.set(key, session);
      }
    }
    while (known.size > REMEMBERED_PER_HOST) known.delete(known.keys().next().value ?? "");
    this.known.set(hostId, known);
    return known;
  }

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private allow(key: string): boolean {
    const now = this.now();
    const current = this.rate.get(key);
    if (!current || now - current.since >= RATE_WINDOW_MS) {
      this.rate.set(key, { since: now, count: 1 });
      if (this.rate.size > SEEN_MAX) this.rate.delete(this.rate.keys().next().value ?? key);
      return true;
    }
    if (current.count >= PROGRAM_NOTICES_PER_MINUTE) return false;
    current.count += 1;
    return true;
  }
}
