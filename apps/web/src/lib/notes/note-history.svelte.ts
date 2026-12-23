import { notesApi } from "./api";
import { ReadQueue } from "./read-queue";
import type { HistoryFilters, HistoryPage, Note } from "./types";

/** Each combination of filters owns its reads. A late answer cannot replace the next search. */
export class NoteHistory {
  page = $state.raw<HistoryPage | null>(null);
  failed = $state(false);
  readingMore = $state(false);
  moreFailed = $state(false);
  private readonly queue = new ReadQueue();
  private shown = 1;

  constructor(readonly filters: HistoryFilters) {}

  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      this.failed = false;
      try {
        const first = await notesApi.history(this.filters);
        const notes = new Map<string, Note>(first.notes.map((note) => [note.id, note]));
        let next = first.next;
        for (let i = 1; i < this.shown && next; i++) {
          const older = await notesApi.history(this.filters, next);
          for (const note of older.notes) if (!notes.has(note.id)) notes.set(note.id, note);
          next = older.next;
        }
        this.page = { ...first, notes: [...notes.values()], next };
        this.moreFailed = false;
      } catch {
        this.failed = true;
      }
    });
  }

  more(): Promise<void> {
    if (this.readingMore || !this.page?.next) return Promise.resolve();
    this.readingMore = true;
    this.moreFailed = false;
    return this.queue.add(async () => {
      try {
        const page = this.page;
        if (!page?.next) return;
        const older = await notesApi.history(this.filters, page.next);
        const seen = new Set(page.notes.map((note) => note.id));
        this.page = { ...page, next: older.next, notes: [...page.notes, ...older.notes.filter((note) => !seen.has(note.id))] };
        this.shown++;
      } catch {
        this.moreFailed = true;
      } finally {
        this.readingMore = false;
      }
    });
  }
}
