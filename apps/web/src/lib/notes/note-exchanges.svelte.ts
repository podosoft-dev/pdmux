import { notesApi } from "./api";
import { notePairs, type NotePair } from "./thread-model";
import { ReadQueue } from "./read-queue";
import type { ExchangePage, NoteExchange } from "./types";

/**
 * Who exchanged notes, the last pair first, for one search (`words`, or everything). Another search
 * is another list, so its answer cannot arrive in this one.
 */
export class NoteExchanges {
  status = $state<"reading" | "ready" | "failed">("reading");
  retentionDays = $state<number | null>(null);
  readingMore = $state(false);
  moreFailed = $state(false);
  private exchanges = $state.raw<readonly NoteExchange[]>([]);
  private next = $state<string | null>(null);
  /** Pages shown, which a refresh reads again. */
  private shown = 1;
  private readonly queue = new ReadQueue();

  constructor(
    readonly words: string = "",
    private readonly read: (words: string, cursor?: string) => Promise<ExchangePage> = notesApi.exchanges,
  ) {}

  readonly pairs: readonly NotePair[] = $derived(notePairs(this.exchanges));
  readonly hasMore = $derived(this.next !== null);

  /** Reads the pages shown again. A failed read keeps what is on screen. */
  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      try {
        let page = await this.read(this.words);
        const exchanges = [...page.exchanges];
        for (let read = 1; read < this.shown && page.next; read += 1) {
          page = await this.read(this.words, page.next);
          exchanges.push(...page.exchanges);
        }
        this.exchanges = exchanges;
        this.next = page.next;
        this.retentionDays = page.retentionDays;
        this.status = "ready";
      } catch {
        if (this.status !== "ready") this.status = "failed";
      }
    });
  }

  retry(): Promise<void> {
    if (this.status === "failed") this.status = "reading";
    return this.refresh();
  }

  more(): Promise<void> {
    if (this.readingMore || !this.next) return Promise.resolve();
    this.readingMore = true;
    this.moreFailed = false;
    return this.queue.add(async () => {
      try {
        if (!this.next) return;
        const page = await this.read(this.words, this.next);
        // A pair that wrote while this was read is on both pages; the first copy is the newer one.
        const ids = new Set(this.exchanges.map(({ last }) => last.id));
        this.exchanges = [...this.exchanges, ...page.exchanges.filter(({ last }) => !ids.has(last.id))];
        this.next = page.next;
        this.shown += 1;
      } catch {
        this.moreFailed = true;
      } finally {
        this.readingMore = false;
      }
    });
  }
}
