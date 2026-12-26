/**
 * The presenter: on `notifications.changed` it reads the feed after its cursor and shows each
 * item this device's settings allow (docs/NOTIFICATIONS.md). Every input is injected, so the
 * shell wires the real stream, settings and screen and a test wires fakes.
 */
import type { PersonalNotice, PersonalNoticePage } from "@pdmux/core";
import { decideNotice, type NoticeDecision } from "./notice-decision";
import type { NoticeSettings } from "./notice-settings";

export interface NoticePresenterDeps {
  /** `GET /notifications`, after `after` (null: only learn the cursor of now). */
  read(after: string | null): Promise<PersonalNoticePage>;
  /** Calls `listener` on `notifications.changed` and after the stream reconnects. */
  listen(listener: () => void): () => void;
  settings(): NoticeSettings;
  locale(): string;
  inFront(): boolean;
  onScreen(item: PersonalNotice): boolean;
  /** The chat told this window of it already (`NoticeContext.told`). */
  told?(item: PersonalNotice): boolean;
  show(item: PersonalNotice, decision: Extract<NoticeDecision, { show: true }>): void | Promise<void>;
  /** Closes what `show` put up for this id, if it is still there. */
  close(id: string): void | Promise<void>;
}

/** Items kept for a click that comes back later (the desktop's), and ids remembered as handled. */
const KEPT = 200;

export class NoticePresenter {
  private cursor: string | null = null;
  private readonly seen = new Set<string>();
  private readonly items = new Map<string, PersonalNotice>();
  private stopListening: (() => void) | null = null;
  private reading: Promise<void> | null = null;
  private again = false;

  constructor(private readonly deps: NoticePresenterDeps) {}

  /** Starts from now: the first read only learns the cursor, so nothing from before is replayed. */
  async start(): Promise<void> {
    if (this.stopListening) return;
    this.stopListening = this.deps.listen(() => void this.pull());
    await this.pull();
  }

  stop(): void {
    this.stopListening?.();
    this.stopListening = null;
  }

  /** An item this window handled, for a click that names it. */
  item(id: string): PersonalNotice | undefined {
    return this.items.get(id);
  }

  /** Reads after the cursor; a call while reading reads once more afterwards. */
  pull(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = (async () => {
      do {
        this.again = false;
        await this.readOnce();
      } while (this.again);
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async readOnce(): Promise<void> {
    let page: PersonalNoticePage;
    try {
      page = await this.deps.read(this.cursor);
    } catch {
      // The next notice or reconnect reads again from the same cursor.
      return;
    }
    const first = this.cursor === null;
    this.cursor = page.cursor;
    if (first) return;
    const over = new Set(page.withdrawn);
    for (const item of page.items) {
      const decision = decideNotice(item, {
        settings: this.deps.settings(),
        locale: this.deps.locale(),
        inFront: this.deps.inFront(),
        onScreen: (candidate) => this.deps.onScreen(candidate),
        told: (candidate) => this.deps.told?.(candidate) ?? false,
        seen: this.seen,
      });
      this.remember(item);
      if (decision.show && !over.has(item.id)) {
        try {
          await this.deps.show(item, decision);
        } catch {
          // One notice that cannot show does not stop the next.
        }
      }
    }
    // What these were about is over. The item is kept: a notification that cannot be closed can still be clicked.
    for (const id of over) {
      try {
        await this.deps.close(id);
      } catch {
        // One that cannot be closed does not stop the next.
      }
    }
  }

  private remember(item: PersonalNotice): void {
    this.seen.add(item.id);
    this.items.set(item.id, item);
    while (this.items.size > KEPT) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
      this.seen.delete(oldest);
    }
  }
}
