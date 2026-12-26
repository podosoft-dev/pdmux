/**
 * The rows of the list of chats: the pages read, what is searched and filtered, and reading again when
 * something changes. ⚠ THE NEWEST QUESTION WINS: an answer to words or a filter that have changed since
 * it was asked is dropped.
 */
import { chatApi } from "./api";
import { becameOf, mergeNext, mergeRefreshed } from "./chat-list-model";
import { chatKey } from "./model";
import { LIST_GAP_MS, Pace } from "./pace";
import type { ChatShow, SessionRow } from "./types";

export const SEARCH_PAUSE_MS = 250;

export type ChatListApi = Pick<typeof chatApi, "sessions">;

export class ChatList {
  rows = $state.raw<SessionRow[]>([]);
  /** Nothing read yet, read, or the first read of what is asked failed. */
  status = $state<"reading" | "ready" | "failed">("reading");
  /** What is typed; the rows answer `words` until the next read is in. */
  typed = $state("");
  words = $state("");
  show = $state<ChatShow>("all");
  next = $state.raw<string | null>(null);
  readingMore = $state(false);
  moreFailed = $state(false);
  /** The row kept although a filter no longer takes it: the one a person has open. */
  keep: string | null = null;
  /** The row the open session has since it ended, by `chatKey`: its id is no longer its name. */
  became = $state<{ from: string; key: string } | null>(null);
  /** The server's time of the rows held. */
  private asOf = "";
  private readonly pace = new Pace(() => this.refresh(), LIST_GAP_MS);
  private generation = 0;
  private pause: ReturnType<typeof setTimeout> | undefined;
  private reading = false;
  private again = false;

  constructor(private readonly api: ChatListApi = chatApi) {}

  async read(): Promise<void> {
    clearTimeout(this.pause);
    const token = ++this.generation;
    const [q, show] = [this.typed.trim(), this.show];
    this.reading = true;
    this.readingMore = false;
    this.moreFailed = false;
    try {
      const page = await this.api.sessions({ q: q || undefined, show });
      if (token !== this.generation) return;
      this.words = q;
      this.rows = page.sessions;
      this.next = page.next;
      this.asOf = page.asOf;
      this.status = "ready";
    } catch {
      if (token !== this.generation) return;
      this.words = q;
      this.rows = [];
      this.next = null;
      this.status = "failed";
    } finally {
      if (token === this.generation) this.settle();
    }
  }

  search(text: string): void {
    this.typed = text;
    clearTimeout(this.pause);
    this.pause = setTimeout(() => void this.read(), SEARCH_PAUSE_MS);
  }

  filter(show: ChatShow): void {
    if (show === this.show) return;
    this.show = show;
    this.rows = [];
    this.status = "reading";
    void this.read();
  }

  /** Something changed, as it may every second: reads again at most every `LIST_GAP_MS`. */
  changed(): void {
    this.pace.now();
  }

  /** The first page again, over the rows read further. */
  async refresh(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    if (this.status !== "ready") return this.read();
    const token = this.generation;
    this.reading = true;
    try {
      const page = await this.api.sessions({ q: this.words || undefined, show: this.show });
      if (token !== this.generation) return;
      const merged = mergeRefreshed(this.rows, page.sessions, page.next);
      const at = this.rows.findIndex((row) => chatKey(row) === this.keep);
      const kept = this.rows[at];
      const ended = kept && becameOf(kept, page.sessions, this.asOf);
      if (kept && ended) this.became = { from: chatKey(kept), key: chatKey(ended) };
      else if (kept && !merged.some((row) => chatKey(row) === this.keep)) {
        merged.splice(Math.min(at, merged.length), 0, { ...kept, notes: 0, answers: 0, waiting: null });
      }
      // The place reached further down stays where it was.
      this.next = merged.length > page.sessions.length && page.next !== null ? this.next : page.next;
      this.rows = ended ? merged.filter((row) => row !== kept) : merged;
      this.asOf = page.asOf;
    } catch {
      // What is on screen stays; the next notice reads it again.
    } finally {
      if (token === this.generation) this.settle();
    }
  }

  async more(): Promise<void> {
    const cursor = this.next;
    if (!cursor || this.readingMore) return;
    const token = this.generation;
    this.readingMore = true;
    this.moreFailed = false;
    try {
      const page = await this.api.sessions({ q: this.words || undefined, show: this.show, cursor });
      if (token !== this.generation) return;
      this.rows = mergeNext(this.rows, page.sessions);
      this.next = page.next;
    } catch {
      if (token === this.generation) this.moreFailed = true;
    } finally {
      if (token === this.generation) this.readingMore = false;
    }
  }

  stop(): void {
    clearTimeout(this.pause);
    this.pace.stop();
    this.generation += 1;
  }

  private settle(): void {
    this.reading = false;
    if (!this.again) return;
    this.again = false;
    void this.refresh();
  }
}
