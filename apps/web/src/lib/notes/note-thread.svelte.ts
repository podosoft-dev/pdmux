import { mergeNotes, newerFirst, sameEnds, stillKept } from "./thread-model";
import { ReadQueue } from "./read-queue";
import type { Note, NotePage } from "./types";

/** Notes one page asks for. */
const NOTES_STEP = 20;
/** The most one page may ask for (`EXCHANGE_PAGE` of the server), and what it gives when it is asked for no size. */
export const NOTES_MAX = 50;
/** Notes of a pair one step tries to show: there is no route for a pair, so others' notes are read past. */
const STEP = 20;
/** Pages one step reads at most, so a rare pair in a busy session does not hold the screen; the rest is one press away. */
const STEP_PAGES = 10;

export interface ThreadSource {
  /** One page of a session's notes, newest first: `limit` of them, or as many as the server gives. */
  read: (cursor?: string, limit?: number) => Promise<NotePage>;
  /** Which of them are this thread's; all of them when it is left out. */
  keep?: (note: Note) => boolean;
  /** Notes already known to be in it (a pair's last one), shown whatever page they are on. */
  known?: readonly Note[];
  /** How many notes the thread had in all when its last one was left `asOf`, when the caller knows. */
  total?: { notes: number; asOf: string };
}

/** Where a note stands in the order. */
type Place = Pick<Note, "createdAt" | "id">;
const newer = (a: Place, b: Place): boolean => a.id !== b.id && newerFirst(a, b) < 0;

/** Pages read one after another. */
interface Read {
  notes: Note[];
  page: NotePage;
  /** The newest and the oldest of them, whoever's they are. */
  first: Place | null;
  last: Place | null;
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
  /** When the newest note a person has seen was left; what came after it is new to them. */
  private seenAt = $state("");
  private readonly queue = new ReadQueue();
  /** The newest and the oldest note read, whoever's they are; null while there was none. */
  private top: Place | null = null;
  private bottom: Place | null = null;
  /**
   * The cursors the answers gave, by the note each goes on from. ⚠ A CURSOR IS A PLACE IN THE ORDER: it holds also
   * when that note is gone, so a page in the middle can be read again without the ones above it.
   */
  private readonly marks = new Map<string, Place & { cursor: string }>();
  private whole = false;

  constructor(private readonly source: ThreadSource) {}

  /** How many older notes there are; null when only the server knows. */
  readonly older = $derived(this.missing(this.notes));
  readonly hasOlder = $derived(this.next !== null && this.older !== 0);
  /** Notes that came since the person last saw the end of the thread. */
  readonly fresh = $derived(this.seenAt ? this.notes.filter((note) => note.createdAt > this.seenAt).length : 0);

  /** The end of the thread is on screen. */
  seen(): void {
    this.seenAt = this.notes.at(-1)?.createdAt ?? "";
  }

  /** The next refresh reads everything shown again: the same notes may read differently (another language). */
  again(): void {
    this.whole = true;
  }

  /**
   * Reads from the newest down to what is shown, however much came meanwhile, and of what is shown only what can
   * still change: a note that waits to be read may have been read, taken back or closed since. Every other one keeps
   * what it says, goes when its time is over, and follows an end that ended. A failed read keeps what is there.
   */
  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      const whole = this.whole;
      try {
        if (!this.top || !this.bottom) await this.start();
        else await this.update(this.top, this.bottom, whole);
        if (whole) this.whole = false;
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
  readOlder(size = NOTES_STEP): Promise<void> {
    if (this.readingOlder || !this.hasOlder) return Promise.resolve();
    this.readingOlder = true;
    this.olderFailed = false;
    return this.queue.add(async () => {
      try {
        if (!this.next) return;
        const read = await this.pages(this.next, size, (found) => this.enough(found), STEP_PAGES);
        this.notes = mergeNotes(read.notes, this.notes);
        this.next = read.page.next;
        this.bottom = read.last ?? this.bottom;
      } catch {
        this.olderFailed = true;
      } finally {
        this.readingOlder = false;
      }
    });
  }

  /** The first notes of a thread that has none. */
  private async start(): Promise<void> {
    const read = await this.pages(undefined, NOTES_STEP, (found) => this.enough(found), STEP_PAGES);
    // Known notes stand in for pages not read yet.
    this.replace(read, this.source.known);
  }

  private async update(top: Place, bottom: Place, whole: boolean): Promise<void> {
    const before = this.retentionDays;
    // A note of the same time as the newest known may stand under it, so the pages go on until an older one.
    const met = (last: Place): boolean => last.createdAt < top.createdAt;
    const down = (last: Place): boolean => !newer(last, bottom);
    let head = whole ? await this.pages(undefined, NOTES_MAX, (_, last) => down(last)) : await this.pages(undefined, NOTES_STEP, (_, last) => met(last), STEP_PAGES);
    // Kept longer than before, notes may be back anywhere.
    if (!whole && head.page.retentionDays !== before) head = await this.pages(undefined, NOTES_MAX, (_, last) => down(last));

    const { last, page } = head;
    // All there is; or so much came that what was shown is far up by now: it is read again when somebody goes there.
    if (!page.next || !last || !(met(last) || down(last))) return this.replace(head);

    const shown = new Map(this.notes.map((note) => [note.id, note]));
    const waiting = await this.recheck(this.notes.filter((note) => newer(last, note)), last, bottom);
    const read = [...head.notes, ...waiting.read];
    const same = sameEnds(read.flatMap((note) => [[shown.get(note.id), note] as const]));
    this.notes = mergeNotes(waiting.kept.filter((note) => stillKept(note, page)).map(same), read);
    this.top = head.first;
    this.retentionDays = page.retentionDays;
    if (down(last)) {
      this.next = page.next;
      this.bottom = last;
    }
  }

  /**
   * The notes among these that a session can still read, read again with what lies between them: no more than that, and
   * nothing where none waits. What an answer does not have any more is gone.
   */
  private async recheck(under: readonly Note[], above: Place, bottom: Place): Promise<{ kept: Note[]; read: Note[] }> {
    const read: Note[] = [];
    let kept = [...under];
    const waits = (note: Note): boolean => note.deliverable && !note.readAt && !newer(bottom, note);
    let from = above;
    for (let note = kept.findLast(waits); note; note = kept.findLast((one) => waits(one) && newer(from, one))) {
      const wanted = note;
      const start = [...this.marks.values()].filter((mark) => newer(mark, wanted)).sort(newerFirst).at(-1);
      if (!start) break;
      // As far as the last one that waits within one page.
      const span = kept.filter((one) => newer(start, one)).reverse().slice(0, NOTES_MAX);
      const size = Math.max(1, span.findLastIndex(waits) + 1);
      const { notes, last, page } = await this.pages(start.cursor, size, (_, end) => !newer(end, wanted));
      kept = kept.filter((one) => !newer(start, one) || (page.next !== null && last !== null && newer(last, one)));
      // A page may go on past the oldest note read. Those wait for a person to ask, or the thread would grow by itself.
      read.push(...notes.filter((one) => !newer(bottom, one)));
      if (!page.next || !last) break;
      from = last;
    }
    return { kept, read };
  }

  private replace(read: Read, known: readonly Note[] = []): void {
    this.notes = mergeNotes(known, read.notes);
    this.next = read.page.next;
    this.retentionDays = read.page.retentionDays;
    this.top = read.first;
    this.bottom = read.last;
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

  /** The first page is of `size`, and where that does not do, the next ones are as large as they get. */
  private async pages(cursor: string | undefined, size: number, done: (found: readonly Note[], last: Place) => boolean, limit = Infinity): Promise<Read> {
    const notes: Note[] = [];
    let first: Place | null = null;
    for (let read = 1; ; read += 1) {
      const page = await this.source.read(cursor, read === 1 ? size : NOTES_MAX);
      const last = page.notes.at(-1) ?? null;
      first ??= page.notes[0] ?? null;
      notes.push(...(this.source.keep ? page.notes.filter(this.source.keep) : page.notes));
      if (page.next && last) this.marks.set(last.id, { id: last.id, createdAt: last.createdAt, cursor: page.next });
      if (!page.next || !last || read >= limit || done(notes, last)) return { notes, page, first, last };
      cursor = page.next;
    }
  }
}
