import { ApiError } from "@podosoft/podokit-api-client";
import type { TerminalSlot } from "@pdmux/core";
import { ReadQueue } from "#lib/notes/read-queue.js";
import { chatApi } from "./api";
import { chatKey, chatRef, unseenOf } from "./model";
import { Pace, SEEN_GAP_MS, UNSEEN_GAP_MS } from "./pace";
import type { ChatLine, NamedSession, SeenTimes, UnseenAnswer, UnseenRow, Waiting } from "./types";

/** What came to one session between two reads. */
export interface Arrival {
  key: string;
  row: UnseenRow;
  /** The newest new message, and how many came; null when the AI only began to wait. */
  message: { line: ChatLine; count: number } | null;
  waiting: Waiting | null;
}

/** What the fleet's event stream tells the inbox (`FleetFeed`). Each is also called when the stream is back. */
export interface ChatFeed {
  onNotesChanged(listener: () => void): () => void;
  onConversationsChanged(listener: () => void): () => void;
  onChatSeen(listener: () => void): () => void;
}

/** A session, with what names it once it ended (`ChatTarget`). */
type Named = Parameters<typeof chatKey>[0];

export interface ChatInboxApi {
  unseen(): Promise<UnseenAnswer>;
  seen(ref: NamedSession, upTo: SeenTimes): Promise<unknown>;
  seenAll(at: string): Promise<unknown>;
}

/** Read again this often whatever was heard: a notice can be lost without the stream noticing. */
const RECHECK_MS = 60_000;
/**
 * An older message is counted and not announced: a connection that is back would announce all it missed. The time a
 * window was hidden is no part of the age: nobody could be told then (`away`).
 */
const ANNOUNCE_WITHIN_MS = 60_000;
/** Who left a chat is told what it had not shown once the place they went to is there: its panes, or the same chat again. */
const LEFT_MS = 500;

/** How many of the last times are kept: over a minute of them, as a new one comes every three seconds at most (`pace.ts`). */
const TIMES_KEPT = 30;
/** Times of messages, oldest first. */
type Times = readonly string[];
const withTime = (times: Times | undefined, at: string): Times => [...(times ?? []), at].slice(-TIMES_KEPT);
/** The newest of them, or the newest no later than `end`; "" without one. */
const newestOf = (times: Times | undefined, end?: string): string => times?.findLast((at) => end === undefined || at <= end) ?? "";

const KINDS = ["notesAt", "answersAt"] as const;
const kindOf = (line: ChatLine): (typeof KINDS)[number] => (line.kind === "note" ? "notesAt" : "answersAt");

/** Whether `one` is the running session that `row` says ended: not the next one with its id, whose messages came after. */
const runsAs = (row: UnseenRow, one: UnseenRow): boolean =>
  row.ended && !one.ended && one.hostId === row.hostId && one.backend === row.backend && one.sessionKey === row.sessionKey
  && (one.last?.at ?? "") <= (row.endedAt ?? row.last?.at ?? "");

/** What is unseen of a row once this much of its session was shown here. */
function leftOf(row: UnseenRow, shown: SeenTimes | undefined, watched: boolean): UnseenRow {
  const { last } = row;
  if (!last || !shown) return row;
  // Of the other kind a row does not say when its newest came: only the server can tell, but for a thread whose end is on screen.
  const whole = watched && last.at <= (shown[kindOf(last)] ?? "");
  const left = (kind: (typeof KINDS)[number], count: number): number => (whole || last.at <= (shown[kind] ?? "") ? 0 : count);
  const [notes, answers] = [left("notesAt", row.notes), left("answersAt", row.answers)];
  return { ...row, notes, answers, last: notes + answers > 0 ? last : null };
}

/**
 * What this person has not seen, session by session, for every place that shows it: the pane heads,
 * the session rows, the list, the previews. One copy a window, so all of them say the same number.
 *
 * ⚠ IT IS THE PERSON'S COUNT, NOT THE SESSION'S. `NoteCounts` says what a session has not read; that
 * goes to 0 as soon as the session reads, and seeing a note here changes nothing about it.
 */
export class ChatInbox {
  private read = $state.raw<UnseenAnswer | null>(null);
  /** The newest notes and answers this window has shown, by session: hidden at once, before the server knows. */
  private shown = $state.raw<ReadonlyMap<string, { readonly [kind in keyof SeenTimes]: Times }>>(new Map());
  /** The session whose newest message is on screen in this window right now (`watch`). */
  watching = $state<string | null>(null);

  readonly known = $derived(this.read !== null);
  /** The server's time of the counts on screen: what "seen all" is said about. */
  readonly asOf = $derived(this.read?.asOf ?? null);
  readonly rows = $derived.by<ReadonlyMap<string, UnseenRow>>(() => {
    const rows = new Map<string, UnseenRow>();
    for (const row of this.read?.sessions ?? []) {
      const key = chatKey(row);
      const left = leftOf(row, this.shownOf(key), key === this.watching);
      if (left.waiting || unseenOf(left) > 0) rows.set(key, left);
    }
    return rows;
  });
  /** Sessions with something unseen, for the one number a menu shows; past 99 when the server left some out. */
  readonly sessions = $derived.by(() => {
    const listed = [...this.rows.values()].filter((row) => unseenOf(row) > 0).length;
    return this.read?.more ? Math.max(100, listed) : listed;
  });

  private readonly listeners = new Set<(arrivals: readonly Arrival[]) => void>();
  private readonly queue = new ReadQueue();
  private readonly unsent = new Map<string, { ref: NamedSession; upTo: SeenTimes }>();
  private sending = false;
  /** The last one did not arrive: it goes with the next read, however soon that is. */
  private lost = false;
  private readonly telling = new Pace(() => this.send(), SEEN_GAP_MS, true);
  /** The newest messages and the last ask known of each session, kept when its row goes: seen is not new again. */
  private readonly newest = new Map<string, Times>();
  private readonly asks = new Map<string, string>();
  /**
   * The sessions whose newest message came while the end of their thread was on screen and is not drawn there yet, with
   * how many were unseen before it. ⚠ SUCH A ROW IS NOT IN `newest` AND `asks`: it is neither told nor seen, and will be one of the two.
   */
  private late = new Map<string, number>();
  private leaving: ReturnType<typeof setTimeout> | undefined;
  /** Since when nobody sees this window, until a read that began after they are back; a new object each time it is hidden. */
  private away: { since: number } | null = null;

  constructor(private readonly api: ChatInboxApi = chatApi) {}

  /** Starts reading on the feed's notices; returns the way to stop. */
  listen(feed: ChatFeed): () => void {
    const pace = new Pace(() => this.refresh(), UNSEEN_GAP_MS);
    const again = (): void => pace.soon();
    const stops = [feed.onNotesChanged(again), feed.onConversationsChanged(again), feed.onChatSeen(again)];
    const timer = setInterval(() => {
      if (!document.hidden) again();
    }, RECHECK_MS);
    const left = (): void => {
      if (document.hidden) this.away = { since: this.away?.since ?? Date.now() };
    };
    const page = typeof document === "undefined" ? null : document;
    if (page) left();
    page?.addEventListener("visibilitychange", left);
    return () => {
      page?.removeEventListener("visibilitychange", left);
      clearInterval(timer);
      clearTimeout(this.leaving);
      pace.stop();
      for (const stop of stops) stop();
    };
  }

  /**
   * Hear what comes from now on. What the first read finds was there already and is not announced, and a message to the
   * thread whose end is on screen only if the person leaves it before that is drawn (`leave`).
   */
  onArrivals(listener: (arrivals: readonly Arrival[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The line of the session a pane or a list row shows; undefined when nothing of it is new. */
  of(slot: Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">): UnseenRow | undefined {
    const ref = chatRef(slot);
    return ref ? this.rows.get(chatKey(ref)) : undefined;
  }

  /** Resolves once a read that started after this call is in. A failed read keeps what is on screen. */
  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      const away = this.away;
      try {
        this.take(await this.api.unseen());
        // An answer from before the window was hidden again does not have what came since.
        if (away && away === this.away && !document.hidden) this.away = null;
      } catch {
        // The next notice or the slow recheck reads it again.
      }
      if (this.lost) void this.send();
      else if (this.unsent.size > 0) this.telling.now();
    });
  }

  /** The person has this session's notes and answers on screen up to these; one time is about both. */
  see(ref: Named, upTo: string | SeenTimes): void {
    if (!this.show(chatKey(ref), ref, typeof upTo === "string" ? { notesAt: upTo, answersAt: upTo } : upTo)) return;
    for (const row of this.read?.sessions ?? []) {
      this.adopt(row);
      const key = chatKey(row);
      // On screen in time, and what the AI asked with it.
      if (!this.isNews(row) && this.late.delete(key) && row.waiting) this.asks.set(key, row.waiting.id);
    }
    this.telling.now();
  }

  /** Whether any of these is news: then it is kept here and told to the server. */
  private show(key: string, ref: NamedSession, upTo: SeenTimes): boolean {
    const shown = { ...this.shown.get(key) };
    const news: SeenTimes = {};
    for (const kind of KINDS) {
      const at = upTo[kind];
      if (!at || at <= newestOf(shown[kind])) continue;
      news[kind] = at;
      shown[kind] = withTime(shown[kind], at);
    }
    if (Object.keys(news).length === 0) return false;
    this.shown = new Map(this.shown).set(key, shown);
    this.unsent.set(key, { ref, upTo: { ...this.unsent.get(key)?.upTo, ...news } });
    return true;
  }

  /** The newest note and answer shown under this name, or the newest no later than `end`. */
  private shownOf(key: string, end?: string): SeenTimes {
    const shown = this.shown.get(key);
    return Object.fromEntries(KINDS.flatMap((kind) => {
      const at = newestOf(shown?.[kind], end);
      return at ? [[kind, at]] : [];
    }));
  }

  /**
   * An ended session has another name (`chatKey`) than the one it was shown under while it ran, and by that one the
   * server finds it no more. What was shown and known of it goes along. ⚠ ONLY WHAT IS NO LATER THAN ITS END: the next
   * session with its id is filed under the old name, and everything of that one came after. Its first messages can be
   * known before this end is, so the newest time alone does not do.
   */
  private adopt(row: UnseenRow): boolean {
    const { hostId, backend, sessionKey, endedAt, chat } = row;
    const [key, before] = [chatKey(row), chatKey({ hostId, backend, sessionKey })];
    const end = endedAt ?? row.last?.at;
    if (key === before || !end) return false;
    const known = newestOf(this.newest.get(before), end);
    if (known > newestOf(this.newest.get(key))) this.newest.set(key, [known]);
    if (!this.show(key, { hostId, backend, sessionKey, endedAt, chat }, this.shownOf(before, end))) return false;
    const waits = this.unsent.get(before)?.upTo;
    if (waits && KINDS.every((kind) => (waits[kind] ?? "") <= end)) this.unsent.delete(before);
    return true;
  }

  /** Everything the counts on screen cover is seen; what came after them stays. */
  async seeAll(): Promise<void> {
    if (!this.asOf) return;
    await this.api.seenAll(this.asOf);
    await this.refresh();
  }

  /** The newest note and answer of the session this window has shown. */
  seenUpTo(ref: Named): SeenTimes {
    return this.shownOf(chatKey(ref));
  }

  /** The end of this session's thread is on screen; returns the way to say it is not any more. */
  watch(ref: Named): () => void {
    const key = chatKey(ref);
    this.watching = key;
    return () => {
      if (this.watching === key) this.watching = null;
    };
  }

  /** The person looks at this thread no more: what came and was not drawn there is told like anything else that comes. */
  leave(ref: Named): void {
    if (!this.late.has(chatKey(ref))) return;
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => {
      // Nobody can be told in a window that was hidden meanwhile: the read after it is back does.
      if (this.read && !this.away) this.tell(this.read, this.read);
    }, LEFT_MS);
  }

  /** Whether its newest message was neither told nor on screen here. */
  private isNews(row: UnseenRow): boolean {
    const { last } = row;
    const key = chatKey(row);
    return last !== null && last.at > newestOf(this.newest.get(key)) && last.at > newestOf(this.shown.get(key)?.[kindOf(last)]);
  }

  private take(answer: UnseenAnswer): void {
    const before = this.read;
    this.read = answer;
    if (answer.sessions.filter((row) => this.adopt(row)).length > 0) this.telling.now();
    this.tell(answer, before);
  }

  /** Tells what is new since `before`; with the same answer twice, what waited for the open chat to draw it. */
  private tell(answer: UnseenAnswer, before: UnseenAnswer | null): void {
    const within = ANNOUNCE_WITHIN_MS + (this.away ? Date.now() - this.away.since : 0);
    const waited = this.late;
    this.late = new Map();
    const arrivals: Arrival[] = [];
    for (const row of answer.sessions) {
      const key = chatKey(row);
      const news = this.isNews(row);
      const fresh = news && row.last !== null && Date.parse(answer.asOf) - Date.parse(row.last.at) < within;
      const past = before?.sessions.find((one) => chatKey(one) === key) ?? before?.sessions.find((one) => runsAs(row, one));
      const had = (past && waited.get(chatKey(past))) ?? unseenOf(past);
      if (before && fresh && key === this.watching) {
        this.late.set(key, had);
        continue;
      }
      const asks = row.waiting !== null && this.asks.get(key) !== row.waiting.id;
      if (news && row.last) this.newest.set(key, withTime(this.newest.get(key), row.last.at));
      if (row.waiting) this.asks.set(key, row.waiting.id);
      if (!before || (!fresh && !asks)) continue;
      arrivals.push({
        key,
        row,
        message: fresh && row.last ? { line: row.last, count: Math.max(1, unseenOf(row) - had) } : null,
        waiting: asks ? row.waiting : null,
      });
    }
    if (arrivals.length > 0) for (const listener of this.listeners) listener(arrivals);
  }

  /** One at a time, the newest of each session. One that did not arrive waits for the next read. */
  private async send(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.lost = false;
    try {
      for (let next = this.first(); next; next = this.first()) {
        const [key, told] = next;
        try {
          await this.api.seen(told.ref, told.upTo);
        } catch (cause) {
          // Refused (an administrator looking as this person, a session that is gone): asking again changes nothing.
          if (!(cause instanceof ApiError) || cause.statusCode < 400 || cause.statusCode >= 500 || cause.statusCode === 429) {
            this.lost = true;
            return;
          }
        }
        if (this.unsent.get(key) === told) this.unsent.delete(key);
      }
    } finally {
      this.sending = false;
    }
  }

  private first(): [string, { ref: NamedSession; upTo: SeenTimes }] | undefined {
    return this.unsent.entries().next().value;
  }
}
