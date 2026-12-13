import type { MuxSession } from "@pdmux/protocol";
import { ProductLogger } from "../logging/product-logger";
import { fill, NOTICE_COPY, NOTICE_LOCALES, type NoticeLocale, type NoticeText } from "./notice-copy";
import type { PdmuxNotices } from "./pdmux-notices";
import { sessionTarget } from "./notice-subject";
import type { NoticeHost } from "./session-notices";

/**
 * A notification a program raised in a terminal (OSC 9, OSC 777, OSC 99, or the bell), as the
 * agent reports it in `heartbeat.notices`.
 *
 * ⚠ LOCAL STRUCTURAL TYPE, IDENTICAL TO THE PROTOCOL CONTRACT (`SessionNotice`). The protocol
 * and agent side is built in another change; when the two are joined this becomes an import
 * from `@pdmux/protocol`. Until then the heartbeat is read defensively (`readProgramNotices`).
 */
export interface ProgramNotice {
  /** The session's key as in `heartbeat.sessions[]`: `sessionId` for native, `tmuxId` for tmux. 1..128. */
  session: string;
  /** Integer ms since epoch on the host. */
  at: number;
  /** 1..16, an OPEN string: today `osc9`, `osc777`, `osc99`, `bell`. */
  source: string;
  /** At most 120 characters, plain text. */
  title?: string;
  /** At most 400 characters. */
  body?: string;
}

export const PROGRAM_NOTICES_PER_BEAT = 16;
export const PROGRAM_TITLE_MAX = 120;
export const PROGRAM_BODY_MAX = 400;
/** One noisy program must not flood the feed: at most this many items per session per minute. */
export const PROGRAM_NOTICES_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60_000;
/** Delivery is at least once; remembered keys (per process) to drop a repeat. */
const SEEN_MAX = 2_000;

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

/** `heartbeat.notices`, read without trusting its shape: invalid entries are dropped, at most 16 kept. */
export function readProgramNotices(value: unknown): ProgramNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: ProgramNotice[] = [];
  for (const entry of value.slice(0, PROGRAM_NOTICES_PER_BEAT)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { session, at, source, title, body } = entry as Record<string, unknown>;
    if (typeof session !== "string" || session.length < 1 || session.length > 128) continue;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) continue;
    if (typeof source !== "string" || source.length < 1 || source.length > 16) continue;
    if (title !== undefined && typeof title !== "string") continue;
    if (body !== undefined && typeof body !== "string") continue;
    notices.push({ session, at, source, ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}) });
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

  async note(host: NoticeHost, sessions: readonly MuxSession[], raw: unknown): Promise<void> {
    const notices = readProgramNotices(raw);
    if (notices.length === 0) return;
    const byKey = new Map<string, MuxSession>();
    for (const session of sessions) {
      if (session.sessionId) byKey.set(session.sessionId, session);
      if (session.tmuxId) byKey.set(session.tmuxId, session);
    }
    for (const notice of notices) {
      // A notice for a session the same beat does not list has nothing to open.
      const session = byKey.get(notice.session);
      if (!session) continue;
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
      const names = { session: session.name, host: host.label };
      const text = (locale: NoticeLocale): NoticeText => {
        const sentence = notice.source === "bell" ? NOTICE_COPY[locale].session.notification.bell : NOTICE_COPY[locale].session.notification.message;
        return { title: title || session.name, message: body || (title ? "" : fill(sentence, names)) };
      };
      const localized = Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, text(locale)])) as Record<NoticeLocale, NoticeText>;
      const target = sessionTarget(host, session);
      if (!target.personal) continue;
      await this.notices.emit({
        event: "session.notification",
        ...localized.en,
        localized,
        path: "/terminals",
        personal: { ...target.personal, source: notice.source },
      });
    }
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
