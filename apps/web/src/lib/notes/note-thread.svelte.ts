import { mergeNotes } from "./thread-model";
import { ReadQueue } from "./read-queue";
import type { Note, NotePage } from "./types";

/** Notes of a pair one step tries to show: there is no route for a pair, so others' notes are read past. */
const STEP = 20;
/** Pages one step reads at most, so a rare pair in a busy session does not hold the screen; the rest is one press away. */
const STEP_PAGES = 10;

export interface ThreadSource {
  /** One page of a session's notes, newest first. */
  read: (cursor?: string) => Promise<NotePage>;
  /** Which of them are this thread's; all of them when it is left out. */
  keep?: (note: Note) => boolean;
  /** Notes already known to be in it (a pair's last one), shown whatever page they are on. */
  known?: readonly Note[];
  /** How many notes the thread had in all when its last one was left `asOf`, when the caller knows. */
  total?: { notes: number; asOf: string };
}

/**
 * One thread of notes: a session's, or a pair's. It belongs to what it was made for; another session
 * gets another thread, so an answer that comes late cannot land in the wrong one.
 *
 * ⚠ READING MARKS NOTHING. A count says what the SESSION has not read.
 */
export class NoteThread {
  /** Oldest first, as they are drawn. */
  notes = $state.raw<readonly Note[]>([]);
  status = $state<"reading" | "ready" | "failed">("reading");
  retentionDays = $state<number | null>(null);
  readingOlder = $state(false);
  olderFailed = $state(false);
  private next = $state<string | null>(null);
  /** Older notes a page had past the oldest shown. They wait for a person to ask, or the thread would grow by a page with every notice. */
  private spare = $state.raw<readonly Note[]>([]);
  /** When the newest note a person has seen was left; what came after it is new to them. */
  private seenAt = $state("");
  private readonly queue = new ReadQueue();

  constructor(private readonly source: ThreadSource) {}

  /** How many older notes there are; null when only the server knows. */
  readonly older = $derived(this.missing(this.notes));
  readonly hasOlder = $derived((this.next !== null || this.spare.length > 0) && this.older !== 0);
  /** Notes that came since the person last saw the end of the thread. */
  readonly fresh = $derived(this.seenAt ? this.notes.filter((note) => note.createdAt > this.seenAt).length : 0);

  /** The end of the thread is on screen. */
  seen(): void {
    this.seenAt = this.notes.at(-1)?.createdAt ?? "";
  }

  /**
   * Reads from the newest down to the oldest note shown and puts that in its place, so a note that
   * came, one that was read and one whose time is over all show. A failed read keeps what is there.
   */
  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      const floor = this.notes[0];
      try {
        const { notes, page } = await this.pages(undefined, (found, last) => (floor ? last <= floor.createdAt : this.enough(found)), floor ? Infinity : STEP_PAGES);
        // Known notes stand in for pages not read yet; read again, the answer alone says what is left.
        this.notes = mergeNotes(floor ? [] : (this.source.known ?? []), floor ? notes.filter((note) => note.createdAt >= floor.createdAt) : notes);
        this.spare = floor ? notes.filter((note) => note.createdAt < floor.createdAt) : [];
        this.next = page.next;
        this.retentionDays = page.retentionDays;
        this.status = "ready";
      } catch {
        if (this.status !== "ready") this.status = "failed";
      }
    });
  }

  /** Reads again after a failure, and says so while it does. */
  retry(): Promise<void> {
    if (this.status === "failed") this.status = "reading";
    return this.refresh();
  }

  /** The next older notes. */
  readOlder(): Promise<void> {
    if (this.readingOlder || !this.hasOlder) return Promise.resolve();
    this.readingOlder = true;
    this.olderFailed = false;
    return this.queue.add(async () => {
      try {
        const spare = this.spare;
        const read = this.next && !(spare.length > 0 && this.enough(spare)) ? await this.pages(this.next, (found) => this.enough([...spare, ...found]), STEP_PAGES) : null;
        this.notes = mergeNotes(spare, read?.notes ?? [], this.notes);
        this.spare = [];
        if (read) this.next = read.page.next;
      } catch {
        this.olderFailed = true;
      } finally {
        this.readingOlder = false;
      }
    });
  }

  /** What is left of the thread's count. Notes that came after it was taken are not in it. */
  private missing(shown: readonly Note[]): number | null {
    const { total } = this.source;
    return total ? Math.max(0, total.notes - shown.filter((note) => note.createdAt <= total.asOf).length) : null;
  }

  private enough(found: readonly Note[]): boolean {
    // Without a filter a page is a step; with one, pages are read until a step's worth is the thread's.
    return !this.source.keep || found.length >= STEP || this.missing(mergeNotes(this.notes, found)) === 0;
  }

  private async pages(cursor: string | undefined, done: (found: readonly Note[], last: string) => boolean, limit: number): Promise<{ notes: Note[]; page: NotePage }> {
    const notes: Note[] = [];
    for (let read = 1; ; read += 1) {
      const page = await this.source.read(cursor);
      notes.push(...(this.source.keep ? page.notes.filter(this.source.keep) : page.notes));
      if (!page.next || read >= limit || done(notes, page.notes.at(-1)?.createdAt ?? "")) return { notes, page };
      cursor = page.next;
    }
  }
}
