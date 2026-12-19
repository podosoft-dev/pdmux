import type { TerminalSlot } from "@pdmux/core";
import { notesApi } from "./api";
import { countsByKey, noteKey, unreadFor } from "./notes-model";
import { ReadQueue } from "./read-queue";
import type { NoteCount, NoteSessionRef } from "./types";

/**
 * The organization's unread note counts, read again on every `notes.changed` (and the stream's
 * `ready` and `resync`). One copy for the whole shell, so the session rows and the menus agree.
 * A failed read keeps what is on screen.
 */
export class NoteCounts {
  counts = $state<ReadonlyMap<string, NoteCount>>(new Map());
  /** Whether they were read at all: before that, "takes notes" would be a guess. */
  known = $state(false);
  private readonly queue = new ReadQueue();

  constructor(private readonly read: () => Promise<NoteCount[]> = notesApi.counts) {}

  /** Starts listening on the feed; returns the way to stop. */
  listen(feed: { onNotesChanged(listener: () => void): () => void }): () => void {
    return feed.onNotesChanged(() => void this.refresh());
  }

  /** Resolves once a read that started after this call is in. */
  refresh(): Promise<void> {
    return this.queue.refresh(async () => {
      try {
        this.counts = countsByKey(await this.read());
        this.known = true;
      } catch {
        // The next notice reads them again.
      }
    });
  }

  /** The session's line, or undefined when it has no unread note and takes them. */
  of(ref: NoteSessionRef): NoteCount | undefined {
    return this.counts.get(noteKey(ref));
  }

  unread(slot: Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">): number {
    return unreadFor(this.counts, slot);
  }
}
