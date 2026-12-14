import type { TerminalSlot } from "@pdmux/core";
import { notesApi } from "./api";
import { countsByKey, unreadFor } from "./notes-model";
import type { NoteCount } from "./types";

/**
 * The organization's unread note counts, read again on every `notes.changed` (and the stream's
 * `ready` and `resync`). One copy for the whole shell, so the session rows and the menus agree.
 * A failed read keeps what is on screen.
 */
export class NoteCounts {
  counts = $state<ReadonlyMap<string, NoteCount>>(new Map());
  private reading = false;
  private again = false;

  constructor(private readonly read: () => Promise<NoteCount[]> = notesApi.counts) {}

  /** Starts listening on the feed; returns the way to stop. */
  listen(feed: { onNotesChanged(listener: () => void): () => void }): () => void {
    return feed.onNotesChanged(() => void this.refresh());
  }

  async refresh(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      this.counts = countsByKey(await this.read());
    } catch {
      // The next notice reads them again.
    } finally {
      this.reading = false;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    }
  }

  unread(slot: Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">): number {
    return unreadFor(this.counts, slot);
  }
}
