import { renameSlotSessions } from "@pdmux/core";
import { SESSION_NAME_PATTERN } from "@pdmux/protocol/terminal";
import type { Messages } from "#lib/i18n/messages.js";
import { openPaneOutput } from "../pane-output.js";
import { revealSession, sessionCell } from "../reveal-session.js";
import type { ListedSession } from "../session-list.js";
import { renameCopy, renameSession } from "../session-rename.js";
import type { ShellState } from "../shell-state.svelte.js";
import { noteRef } from "#lib/notes/notes-model.js";
import type { NoteSessionRef } from "#lib/notes/types.js";

/**
 * What a session's row menu does, shared by the desktop list and the phone's session sheet so the
 * two cannot drift (2026-12 review, g: the sheet became the only place a phone manages a session).
 * One row at a time is renamed in place; its draft and refusal live here, not in the row.
 */
export class SessionRowActions {
  renaming = $state<string | null>(null);
  draft = $state("");
  renameError = $state("");
  renameBusy = $state(false);
  terminating = $state<ListedSession | null>(null);
  terminateOpen = $state(false);

  constructor(
    private readonly shell: ShellState,
    private readonly messages: () => Messages,
    /** A phone shows one pane: revealing a session swaps it in rather than adding a pane. */
    private readonly stacked: () => boolean,
  ) {}

  startRename(session: ListedSession): void {
    this.renaming = session.key;
    this.draft = session.name;
    this.renameError = "";
  }

  cancelRename(): void {
    this.renaming = null;
    this.renameError = "";
  }

  async saveRename(event: SubmitEvent, session: ListedSession): Promise<void> {
    event.preventDefault();
    if (this.renameBusy) return;
    const name = this.draft.trim();
    if (name === session.name) return this.cancelRename();
    if (!SESSION_NAME_PATTERN.test(name)) {
      this.renameError = this.messages().sessionRename.hint;
      return;
    }
    this.renameBusy = true;
    try {
      const renamed = await renameSession(session.slot, name, renameCopy(this.messages()));
      // The panes showing it follow the new name, as the rename dialog's do.
      const next = renameSlotSessions(this.shell.layout, renamed.hostId, renamed, renamed.name);
      if (next !== this.shell.layout) this.shell.apply(next);
      this.renaming = null;
      this.renameError = "";
      await this.shell.feed.refresh();
    } catch (cause: unknown) {
      this.renameError = cause instanceof Error ? cause.message : this.messages().sessionRename.failed;
    } finally {
      this.renameBusy = false;
    }
  }

  open(session: ListedSession): Promise<void> {
    return revealSession(this.shell, session.slot, this.stacked());
  }

  /** Bring the session into a pane, then open that pane's output once it is drawn. */
  async showOutput(session: ListedSession): Promise<void> {
    await this.open(session);
    const slotId = this.shell.layout.slots[sessionCell(this.shell.layout.slots, session.slot)]?.id;
    if (slotId) await openPaneOutput(slotId);
  }

  /** Null for a session the notes routes cannot name (no session id yet). */
  noteRef(session: ListedSession): NoteSessionRef | null {
    return noteRef(session.slot);
  }

  unreadNotes(session: ListedSession): number {
    return this.shell.notes.unread(session.slot);
  }

  openChat(session: ListedSession): void {
    const ref = this.noteRef(session);
    if (ref) this.shell.notePanel.showChat(ref);
  }

  openNotes(session: ListedSession): void {
    const ref = this.noteRef(session);
    if (ref) this.shell.notePanel.show({ ref, name: session.name, host: session.hostName });
  }

  terminate(session: ListedSession): void {
    this.terminating = session;
    this.terminateOpen = true;
  }
}
