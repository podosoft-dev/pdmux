import type { MuxSession } from "@pdmux/protocol";
import { noteKey, noteRef } from "./notes-model";
import { NoteThread } from "./note-thread.svelte";
import type { NotePage, NoteSessionRef } from "./types";

/** The longest list a report carries: one this long may leave sessions out. */
const SESSIONS_MAX = 256;

/** A session as its host's report lists it. */
type Listed = Pick<MuxSession, "backend" | "sessionId" | "tmuxId">;

/**
 * The notes of the session a person opened, also after it ended.
 *
 * ⚠ ITS ID IS ANOTHER SESSION'S THEN: tmux gives a number again. The first answer says when it was
 * read (or the opener does: a notice is about the session of its own time), every later read asks for the session of that moment, and once an answer says when that one
 * ended, for the one that ended then.
 */
export class SessionThread {
  readonly thread: NoteThread;
  private endedAt = $state<string | null>(null);
  /** A report of its host named it, and a later one did not: all there is to know of a session without notes. */
  private listed = false;
  private gone = $state(false);
  readonly ended = $derived(this.gone || this.endedAt !== null);

  constructor(
    readonly ref: NoteSessionRef,
    private readonly read: (ref: NoteSessionRef & { at?: string; endedAt?: string }, cursor?: string) => Promise<NotePage>,
    private openedAt?: string,
  ) {
    this.thread = new NoteThread({ read: (cursor) => this.page(cursor) });
  }

  refresh(): Promise<void> {
    return this.thread.refresh();
  }

  /** What its host runs, by the last report; nothing while that is not known. Read as the server reads one (`noteHeartbeat`). */
  reported(sessions: readonly Listed[] | undefined): void {
    if (!sessions || sessions.length >= SESSIONS_MAX) return;
    const refs = sessions.flatMap((session) => noteRef({ ...session, hostId: this.ref.hostId }) ?? []);
    if (refs.some((ref) => noteKey(ref) === noteKey(this.ref))) this.listed = true;
    else if (this.listed && (this.ref.backend === "tmux" || refs.some((ref) => ref.backend === "native"))) this.gone = true;
  }

  private async page(cursor?: string): Promise<NotePage> {
    const page = await this.read({ ...this.ref, ...(this.endedAt ? { endedAt: this.endedAt } : this.openedAt ? { at: this.openedAt } : {}) }, cursor);
    this.openedAt ??= page.asOf;
    this.endedAt ??= page.endedAt;
    // No note says when it ended, so these may be the next session's. The thread keeps what it shows.
    if (this.gone && !this.endedAt) throw new Error("No note says when the session ended.");
    return page;
  }
}
