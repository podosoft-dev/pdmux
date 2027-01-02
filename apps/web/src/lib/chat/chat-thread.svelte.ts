import { ApiError } from "@podosoft/podokit-api-client";
import type { MuxSession } from "@pdmux/protocol";
import { conversationsApi, type History } from "#lib/conversations/api.js";
import { mergeMessages, type Message, type Outgoing, type Summary } from "#lib/conversations/model.js";
import { notesApi } from "#lib/notes/api.js";
import { NOTES_MAX } from "#lib/notes/note-thread.svelte.js";
import { ReadQueue } from "#lib/notes/read-queue.js";
import { SessionThread } from "#lib/notes/session-thread.svelte.js";
import type { NotePage, NoteSessionRef, SessionNote } from "#lib/notes/types.js";
import { chatApi } from "./api";
import { noteRefOf } from "./model";
import { OutgoingLedger, type OutgoingRow } from "./outgoing.svelte";
import { MESSAGES_GAP_MS, Pace, SESSION_GAP_MS } from "./pace";
import { SizedReads } from "./sized-reads";
import { mergeTimeline, type TimelineItem, type TimelineSource } from "./timeline";
import type { ChatRef, ChatTarget, SeenTimes, SessionRow } from "./types";

export interface ChatThreadApi {
  notes(ref: NoteSessionRef & { at?: string; endedAt?: string }, cursor?: string, limit?: number, since?: string): Promise<NotePage>;
  session(ref: (ChatRef & { endedAt?: string }) | { chat: string }): Promise<{ session: SessionRow | null }>;
  history(id: string, before?: string, limit?: number): Promise<History>;
}

/** The part of the fleet's feed a thread reads again on. */
export interface ThreadFeed {
  onNotesChanged(listener: () => void): () => void;
  onConversationsChanged(listener: () => void): () => void;
}

/** A notice can be lost without the stream noticing. */
const RECHECK_MS = 30_000;
/** AI messages one page asks for. */
const MESSAGES_STEP = 20;
/** The most one page may ask for (`MESSAGES_PAGE` of the server). */
const MESSAGES_MAX = 100;
/** Reads one step takes at most, so a rare kind in a long session does not hold the screen; the rest is one press away. */
const STEP_PAGES = 10;
/** What could not be read is read again this soon, and this often once that lasts. */
const RETRY_MS = 5_000;
const RETRY_LASTING_MS = 10_000;
/** Failing for this long is said. One lost read is no news. */
const LASTING_MS = 4_000;

/** What was read of one AI chat. */
interface Chat {
  summary: Summary;
  /** Oldest first. */
  messages: Message[];
  next: string | null;
  /** What waits to be delivered, or was not, by the last read of the newest page. */
  outgoing: Outgoing[];
  /** Whether a page of it was read: an older chat waits until the newer one has no page left. */
  opened: boolean;
  /**
   * Its newest page is still to be read, whatever the chat is by now: it came while the thread was open, or it could be
   * written to at the last read and cannot any more, and what it said last may have come in between.
   */
  due: boolean;
}

const anything = (): boolean => true;
/** It will change by itself, also in a chat that is over. */
const onItsWay = (one: Pick<OutgoingRow, "state">): boolean => one.state === "waiting" || one.state === "delivered";
const refusedForGood = (cause: unknown): boolean => cause instanceof ApiError && (cause.statusCode === 403 || cause.statusCode === 404);

/**
 * One session's notes and AI chats, read into one order (`mergeTimeline`). It belongs to the session it
 * was made for: another session gets another thread, so a late answer cannot land in the wrong one.
 *
 * ⚠ ITS TMUX ID IS ANOTHER SESSION'S ONCE IT ENDED. The notes stay with it (`SessionThread`); the list of
 * chats is not asked by that id again unless the moment it ended is known. A chat already known is read by
 * its own id, which nothing else ever has.
 */
export class ChatThread {
  private readonly noted: SessionThread;
  private chats = $state.raw<readonly Chat[]>([]);
  private readonly queue = new ReadQueue();
  private started = $state(false);
  private notesFailed = $state(false);
  /** This person has no notes here (a host shared from another organization), which is no failure. */
  private notesRefused = $state(false);
  private listFailed = $state(false);
  private pagesFailed = $state(false);
  private readonly aiFailed = $derived(this.listFailed || this.pagesFailed);
  /** The AI side was read once: what fails after that leaves on screen what was there. */
  private aiRead = $state(false);
  private listed = false;
  /** The last read of the notes or of the AI failed. */
  readonly failing = $derived(this.notesFailed || this.aiFailed);
  private failedSince: number | null = null;
  private lasting = $state(false);
  /** Reads everything again after so long, or not at all; there while the thread listens. */
  private retry: ((after: number | null) => void) | null = null;
  readingOlder = $state(false);
  olderFailed = $state(false);
  private readonly sized = new SizedReads();
  /** The step back on its way; what it looks for, and how many of it were shown when it was asked for. */
  private olderRead: Promise<void> = Promise.resolve();
  private looking: { match: (item: TimelineItem) => boolean; before: number } | null = null;
  /** Nobody has the thread on screen any more: a step back on its way goes no further. */
  private left = false;

  constructor(
    readonly target: ChatTarget,
    private readonly api: ChatThreadApi = { notes: notesApi.session, session: chatApi.session, history: conversationsApi.history },
    /** What this browser did to the prompts since they were read: the box's, so it is there on the way back. */
    private readonly ledger = new OutgoingLedger(),
  ) {
    this.noted = new SessionThread(
      { ...noteRefOf(target), ...(target.endedAt ? { endedAt: target.endedAt } : {}) },
      async (ref, cursor, limit, since) => {
        try {
          const page = await this.sized.read((size) => api.notes(ref, cursor, size, size === undefined ? undefined : since), limit);
          this.notesFailed = this.notesRefused = false;
          return page;
        } catch (cause) {
          this.notesRefused = refusedForGood(cause);
          this.notesFailed = !this.notesRefused;
          throw cause;
        }
      },
    );
  }

  /** The session's AI chats, newest first. */
  readonly conversations = $derived.by<Summary[]>(() => this.chats.map((chat) => chat.summary));
  readonly ended = $derived.by(() => !!this.target.endedAt || !!this.target.chat || this.noted.ended);
  readonly retentionDays = $derived.by(() => this.noted.thread.retentionDays);

  private readonly noteSource = $derived.by<TimelineSource>(() => ({
    items: (this.notesRefused ? [] : this.noted.thread.notes).map((note) => ({ kind: "note", key: `n/${note.id}`, at: note.createdAt, note: note as SessionNote })),
    more: this.noted.thread.hasOlder && !this.notesRefused,
  }));
  private readonly aiSource = $derived.by<TimelineSource>(() => {
    const items: TimelineItem[] = [];
    let more = false;
    for (const chat of this.chats) {
      if (!chat.opened) {
        // A chat that came just now takes nothing away from what is on screen, also while it cannot be read.
        if (chat.due) continue;
        more = true;
        break;
      }
      items.unshift(...chat.messages.map((message): TimelineItem => ({
        kind: "message",
        key: `m/${chat.summary.id}/${message.id}`,
        at: message.createdAt,
        message,
        chat: { id: chat.summary.id, provider: chat.summary.provider, conversation: chat.summary.conversation },
      })));
      if (chat.next) {
        more = true;
        break;
      }
    }
    // A source that could not be read holds nothing back (`mergeTimeline`).
    return { items: items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), more: more && (items.length > 0 || !this.aiFailed) };
  });
  private readonly timeline = $derived(mergeTimeline([this.noteSource, this.aiSource]));
  readonly items = $derived(this.timeline.items);
  readonly more = $derived(this.timeline.more);
  /**
   * The prompts on their way to an AI, chat by chat and as sent. ⚠ NOT PART OF THE TIMELINE: nothing counts them.
   * What did not go is its sender's to write again or to remove: another person could do neither with it.
   */
  readonly outgoing = $derived.by<OutgoingRow[]>(() =>
    [...this.chats].reverse().flatMap((chat) => this.ledger.rows(chat.summary.id, chat.outgoing)).filter((row) => row.mine || onItsWay(row)),
  );

  /**
   * How far the notes and the answers are on screen, each for itself. ⚠ A CHAT THAT IS DUE MAY HOLD AN ANSWER NOBODY SAW:
   * no answer that came after the last one known of it counts, or that one would be seen without having been shown.
   */
  readonly drawn = $derived.by<SeenTimes>(() => {
    const limits = this.chats.filter((chat) => chat.due).map((chat) => chat.messages.at(-1)?.createdAt ?? chat.summary.createdAt);
    const times: SeenTimes = {};
    for (const item of this.items) {
      if (item.kind === "note") times.notesAt = item.at;
      else if (item.message.role === "assistant" && limits.every((limit) => item.at <= limit)) times.answersAt = item.at;
    }
    return times;
  });

  private readonly withoutNotes = $derived.by(() => this.notesFailed && this.noted.thread.status !== "ready");
  private readonly withoutAi = $derived(this.aiFailed && !this.aiRead);
  /** `failed` only when nothing was ever read. */
  readonly status = $derived<"reading" | "ready" | "failed">(
    !this.started ? "reading" : (this.withoutNotes || this.notesRefused) && this.withoutAi ? "failed" : "ready",
  );
  /** The side that was never read, while the other one was. */
  readonly missing = $derived<"notes" | "ai" | null>(
    !this.started || this.status === "failed" ? null : this.withoutNotes ? "notes" : this.withoutAi ? "ai" : null,
  );
  /** What is on screen stays, and nothing new has been read for a while. */
  readonly away = $derived(this.lasting && this.failing && this.status === "ready" && this.missing === null);

  /**
   * Reads again on the feed's notices and now and then; returns the way to stop. An AI that writes changes the
   * messages of the newest chat: those are read often, and what changes seldom (`SESSION_GAP_MS`) is not.
   */
  listen(feed: ThreadFeed): () => void {
    const notes = new Pace(() => this.step(() => this.readNotes()), MESSAGES_GAP_MS);
    const messages = new Pace(() => this.step(() => this.readPages(false)), MESSAGES_GAP_MS);
    const session = new Pace(() => this.step(() => this.readSession()), SESSION_GAP_MS);
    const all = new Pace(() => this.refresh(), RETRY_MS);
    let stopped = false;
    this.left = false;
    let moment: { notes?: true; chats?: true } | null = null;
    const hear = (kind: "notes" | "chats"): void => {
      if (moment) {
        moment[kind] = true;
        return;
      }
      const heard: { notes?: true; chats?: true } = { [kind]: true };
      moment = heard;
      queueMicrotask(() => {
        moment = null;
        if (stopped) return;
        // The stream names every kind in one moment when it is back, and anything may have been missed.
        if (this.failing || (heard.notes && heard.chats)) all.now();
        else if (heard.notes) notes.now();
        else {
          messages.now();
          session.now();
        }
      });
    };
    let again: ReturnType<typeof setTimeout> | undefined;
    this.retry = (after) => {
      clearTimeout(again);
      if (after !== null) again = setTimeout(() => all.now(), after);
    };
    const stops = [feed.onNotesChanged(() => hear("notes")), feed.onConversationsChanged(() => hear("chats"))];
    const timer = setInterval(() => {
      if (!document.hidden) hear("chats");
    }, RECHECK_MS);
    return () => {
      stopped = true;
      this.left = true;
      clearInterval(timer);
      clearTimeout(again);
      this.retry = null;
      for (const pace of [notes, messages, session, all]) pace.stop();
      for (const stop of stops) stop();
    };
  }

  /**
   * What its host runs, by the last report: how a session without notes is known to have ended, and how one that was
   * only missing is known to run on. That one is read again: nothing of it was while it seemed to be over.
   */
  reported(sessions: readonly Pick<MuxSession, "backend" | "sessionId" | "tmuxId" | "createdAt">[] | undefined): void {
    const { ended } = this.noted;
    this.noted.reported(sessions);
    if (ended && !this.noted.ended) void this.refresh();
  }

  /** It ended before this was made, or its id is another session's now. `born`: when it was created, where that is known. */
  over(born?: number): void {
    this.noted.over(born);
  }

  /** `whole`: also the older notes shown, which may read differently now (another language). */
  refresh(whole = false): Promise<void> {
    if (whole) this.noted.thread.again();
    return this.queue.refresh(async () => {
      await this.readList();
      await this.readPages(true);
      this.started = true;
      this.judge();
    });
  }

  private step(read: () => Promise<void>): Promise<void> {
    return this.queue.add(async () => {
      await read();
      this.judge();
    });
  }

  /** After every read: what fails is read again before the next slow check, and is said once it lasts. */
  private judge(): void {
    if (!this.failing) {
      this.failedSince = null;
      this.lasting = false;
      this.retry?.(null);
      return;
    }
    this.failedSince ??= Date.now();
    if (Date.now() - this.failedSince >= LASTING_MS) this.lasting = true;
    this.retry?.(this.lasting ? RETRY_LASTING_MS : RETRY_MS);
  }

  private async readNotes(): Promise<void> {
    // Named by its chat, a session has no note: the notes of its tmux id are another's (`ChatTarget`).
    if (!this.target.chat) await this.noted.refresh();
  }

  /** The session's notes and its chats, and what one that is new or has just ended said. */
  private async readSession(): Promise<void> {
    await this.readList();
    if (this.chats.some((chat, index) => chat.due || (index === 0 && !chat.opened))) await this.readPages(false);
  }

  /**
   * Reads on until something older that `match` takes is shown, or nothing is left, at most `STEP_PAGES` steps. Asked
   * for while it reads, it goes on for the new `match`, with as many steps again: the person chose something else.
   */
  older(match: (item: TimelineItem) => boolean = anything): Promise<void> {
    if (this.readingOlder) {
      if (this.looking?.match !== match) this.looking = { match, before: this.items.filter(match).length };
      return this.olderRead;
    }
    if (!this.more) return Promise.resolve();
    this.readingOlder = true;
    this.olderFailed = false;
    this.looking = { match, before: this.items.filter(match).length };
    return (this.olderRead = this.step(async () => {
      let asked = this.looking;
      try {
        for (let step = 0; step < STEP_PAGES && this.more && !this.left; step += 1) {
          for (const source of this.timeline.next) {
            if (this.left) break;
            // One at a time. Where the first page shows nothing that `match` takes, the next ones are as large as they get.
            if (!(await (source === 0 ? this.readOlderNotes(step > 0) : this.readOlderChat(step > 0)))) this.olderFailed = true;
          }
          if (this.olderFailed) break;
          const now = this.looking!;
          if (this.items.filter(now.match).length > now.before) break;
          if (now !== asked) step = -1;
          asked = now;
        }
      } finally {
        this.readingOlder = false;
      }
    }));
  }

  private async readOlderNotes(large: boolean): Promise<boolean> {
    await this.noted.thread.readOlder(large ? NOTES_MAX : undefined);
    return !this.noted.thread.olderFailed || this.notesRefused;
  }

  /** The next page back of the AI side: of the oldest chat opened, else the newest page of the chat before it. */
  private async readOlderChat(large = false): Promise<boolean> {
    const chat = this.chats.find((one) => !one.opened || one.next !== null);
    if (!chat) return true;
    try {
      const sent = this.ledger.mark(chat.summary.id);
      const page = await this.history(chat.summary.id, chat.opened ? (chat.next ?? undefined) : undefined, large ? MESSAGES_MAX : MESSAGES_STEP);
      // An older page says nothing about what is on its way.
      if (!chat.opened) this.ledger.settle(chat.summary.id, sent, page.outgoing ?? []);
      this.put(chat.summary.id, (now) => ({
        summary: page.conversation,
        outgoing: chat.opened ? now.outgoing : (page.outgoing ?? []),
        messages: mergeMessages(page.messages, now.messages),
        next: page.next,
        opened: true,
        due: chat.opened ? now.due : chat.summary.connected && !page.conversation.connected,
      }));
      return true;
    } catch (cause) {
      if (!refusedForGood(cause)) return false;
      if (!chat.opened || !chat.next) this.drop(chat.summary.id);
      // The message the page goes on from is not kept any more, so nothing older is; or the chat itself is gone.
      else if (!(await this.readNewest((one) => one.summary.id === chat.summary.id))) return false;
      else this.put(chat.summary.id, (now) => (now.next === chat.next ? { ...now, messages: now.messages.filter((one) => one.id !== chat.next), next: null } : now));
      return true;
    }
  }

  private history(id: string, before: string | undefined, size: number): Promise<History> {
    return this.sized.read((limit) => this.api.history(id, before, limit), size);
  }

  /**
   * The newest page of a chat, and where more came than it holds the ones before it, until they meet what was read: a
   * person further up keeps what they read. After too many of them the thread starts from here again.
   */
  private async newest(chat: Chat): Promise<History> {
    const known = new Set(chat.messages.map((message) => message.id));
    const first = await this.history(chat.summary.id, undefined, MESSAGES_STEP);
    let { messages, next } = first;
    for (let step = 1; step < STEP_PAGES && next && known.size > 0 && !messages.some((message) => known.has(message.id)); step += 1) {
      const page = await this.history(chat.summary.id, next, MESSAGES_MAX);
      messages = mergeMessages(page.messages, messages);
      next = page.next;
    }
    return { ...first, messages, next };
  }

  /**
   * The notes, then the list of chats. ⚠ IN THIS ORDER: the notes say that the session ended, and its tmux id asked
   * for by itself then answers with the chats of the session that has it now.
   */
  private async readList(): Promise<void> {
    await this.readNotes();
    const endedAt = this.target.endedAt ?? this.noted.endedMoment ?? undefined;
    // Ended, and no note says when: a tmux id may be another session's by now. The chats known are all there is to read.
    if (!endedAt && !this.target.chat && this.noted.ended && this.target.backend === "tmux") {
      if (this.listed) this.listFailed = false;
      return;
    }
    const { hostId, backend, sessionKey, chat } = this.target;
    try {
      const { session } = await this.api.session(chat && !endedAt ? { chat } : { hostId, backend, sessionKey, ...(endedAt ? { endedAt } : {}) });
      this.listFailed = false;
      this.list(session?.conversations ?? []);
    } catch (cause) {
      this.listFailed = !refusedForGood(cause);
      if (!this.listFailed) this.chats = [];
    }
  }

  /** The newest page of the newest chat, of each one that is due, and of those opened before: of these only the ones that go on unless `all`. */
  private async readPages(all: boolean): Promise<void> {
    let read = await this.readNewest(
      (chat, index) => index === 0 || chat.due || (chat.opened && (all || chat.summary.connected)) || chat.outgoing.some(onItsWay),
    );
    // One that this very read found ended: an answer may have come after its messages were looked up.
    if (read) read = await this.readNewest((chat) => chat.due);
    this.pagesFailed = !read;
    // A chat without a message yet would hold everything back: nothing of it says where it stands in the order.
    for (let step = 0; step < STEP_PAGES && this.aiSource.more && this.aiSource.items.length === 0; step += 1) {
      if (!(await this.readOlderChat())) this.pagesFailed = true;
    }
    if (this.listed && !this.aiFailed) this.aiRead = true;
  }

  /** False when one of them could not be read. */
  private async readNewest(which: (chat: Chat, index: number) => boolean): Promise<boolean> {
    const read = await Promise.all(
      this.chats.filter(which).map(async (chat) => {
        try {
          const sent = this.ledger.mark(chat.summary.id);
          const page = await this.newest(chat);
          // ⚠ ONE STEP WITH THE MESSAGES: a frame shows a prompt on its way or in the record, never both and never neither.
          this.ledger.settle(chat.summary.id, sent, page.outgoing ?? []);
          this.put(chat.summary.id, (now) => ({ ...latest(now, page), due: chat.summary.connected && !page.conversation.connected }));
          return true;
        } catch (cause) {
          if (!refusedForGood(cause)) return false;
          this.drop(chat.summary.id);
          return true;
        }
      }),
    );
    return !read.includes(false);
  }

  /** Takes the server's list, keeping what was read of the chats known already. Of the first one, only the newest is due. */
  private list(summaries: readonly Summary[]): void {
    const known = new Map(this.chats.map((chat) => [chat.summary.id, chat]));
    const first = !this.listed;
    this.listed = true;
    this.chats = [...summaries]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map((summary, index) => {
        const chat = known.get(summary.id);
        if (!chat) return { summary, messages: [], next: null, outgoing: [], opened: false, due: !first || index === 0 || !!summary.undelivered };
        // Over, and written to since it was read: `updatedAt` also tells of one whose host was away at that read.
        const over = !summary.connected && (chat.summary.connected || chat.summary.updatedAt !== summary.updatedAt);
        // What did not go stays with the chat it was sent to, also when another one took its place, until the server clears it.
        const other = (summary.undelivered ?? 0) !== chat.outgoing.filter((row) => row.state !== "delivered").length;
        return { ...chat, summary, due: chat.due || over || (chat.opened && other) };
      });
  }

  private put(id: string, change: (chat: Chat) => Chat): void {
    this.chats = this.chats.map((chat) => (chat.summary.id === id ? change(chat) : chat));
  }

  private drop(id: string): void {
    this.chats = this.chats.filter((chat) => chat.summary.id !== id);
  }
}

/** The newest messages put in place of the end of what was read, without what is not kept any more. */
function latest(chat: Chat, page: History): Omit<Chat, "due"> {
  const read = { summary: page.conversation, outgoing: page.outgoing ?? [], opened: true };
  const past = page.messages.findIndex((message) => message.id === chat.messages[0]?.id);
  // They reach past the oldest one read: those before it wait for a person to ask.
  if (past > 0) return { ...read, messages: page.messages.slice(past), next: page.messages[past]!.id };
  const at = chat.messages.findIndex((message) => message.id === page.messages[0]?.id);
  // They do not meet what was read, or are all there is.
  if (at < 0 || !page.next) return { ...read, messages: page.messages, next: page.next };
  const under = chat.messages.slice(0, at);
  const { keptSince = "" } = page;
  const kept = under.filter((message) => message.createdAt > keptSince);
  // Where one is over, every one before it is.
  return { ...read, messages: [...kept, ...page.messages], next: kept.length < under.length ? null : chat.next };
}
