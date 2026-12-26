/**
 * How often a screen reads again while things keep changing. The server says up to once a second that a host's AI
 * wrote, and one notice can mean several reads: without a limit one open chat uses up what a person may ask a minute.
 */

/** The messages of the open chat, and its notes when a note came. Also how soon any kind reads a second time. */
export const MESSAGES_GAP_MS = 3_000;
/** The counts at the panes and rows, which also bring what a preview or a notice says. */
export const UNSEEN_GAP_MS = 5_000;
/** The page's list of chats. */
export const LIST_GAP_MS = 10_000;
/** Telling the server how far this person has seen. */
export const SEEN_GAP_MS = 10_000;
/** Whether the open session has another AI chat now, with the notes that say whether it still runs. */
export const SESSION_GAP_MS = 15_000;

const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * One kind of read: at once when it is asked for, then at most once every `gap` while it is asked for again, and
 * always once more after the last. After a quiet time the second one waits only `MESSAGES_GAP_MS`: a longer gap is
 * for changes that go on, not for the next message after a page was opened. One on its way is not doubled. In a hidden window it waits until the window is
 * seen; with `leaving` it goes out at once when the window is hidden, as nothing may come after.
 */
export class Pace {
  private due = false;
  private running = false;
  private resting: ReturnType<typeof setTimeout> | null = null;
  /** Runs for a whole gap after a read: nothing asked for by its end is a quiet time. */
  private quieting: ReturnType<typeof setTimeout> | null = null;
  private quiet = true;
  private asked = false;
  private listening = false;

  constructor(
    private readonly read: () => Promise<unknown>,
    private readonly gap: number,
    private readonly leaving = false,
  ) {}

  /** Several notices of one moment (a stream that is back says all of them) are one read. */
  soon(): void {
    if (this.asked) return;
    this.asked = true;
    queueMicrotask(() => {
      if (!this.asked) return;
      this.asked = false;
      this.now();
    });
  }

  now(): void {
    this.due = true;
    this.next();
  }

  stop(): void {
    this.due = false;
    this.asked = false;
    this.clear();
    this.listen(false);
  }

  private readonly next = (): void => {
    this.listen(this.due);
    if (!this.due || this.running) return;
    if (hidden() ? !this.leaving : this.resting !== null) return;
    this.due = false;
    this.listen(false);
    this.running = true;
    this.clear();
    this.resting = setTimeout(() => {
      this.resting = null;
      this.next();
    }, this.quiet ? Math.min(MESSAGES_GAP_MS, this.gap) : this.gap);
    this.quiet = false;
    this.quieting = setTimeout(() => {
      this.quieting = null;
      this.quiet = !this.due;
    }, this.gap);
    void this.read()
      .catch(() => undefined)
      .finally(() => {
        this.running = false;
        this.next();
      });
  };

  private clear(): void {
    for (const timer of [this.resting, this.quieting]) if (timer !== null) clearTimeout(timer);
    this.resting = this.quieting = null;
  }

  /** Heard only while something is due, so a pace that is let go leaves nothing behind. */
  private listen(on: boolean): void {
    if (on === this.listening || typeof document === "undefined") return;
    this.listening = on;
    if (on) document.addEventListener("visibilitychange", this.next);
    else document.removeEventListener("visibilitychange", this.next);
  }
}
