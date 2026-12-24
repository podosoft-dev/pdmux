import type { HostView } from "#lib/dashboard/types.js";
import type { NoteCounts } from "./notes-counts.svelte";
import type { SessionNudge } from "./session-nudge.svelte";
import type { NoteSessionRef } from "./types";

/** A session whose notes a person asked to see. */
export interface NotePanelTarget {
  ref: NoteSessionRef;
  name: string;
  host: string | null;
  /** The session that had this id at that time (ISO), for a notice of then. Absent: the one that has it now. */
  at?: string;
}

/**
 * Which session's notes the panel shows. One panel for the shell, as the host editor's: the session
 * list's menu, the phone's sheet and the page of every exchange open the same one.
 */
export class NotePanel {
  open = $state(false);
  chatOpen = $state(false);
  chat = $state.raw<{ hostId: string; backend: "native" | "tmux"; sessionKey: string } | null>(null);

  showChat(ref: NoteSessionRef): void {
    const sessionKey = ref.backend === "native" ? ref.sessionId : ref.tmuxId;
    if (!sessionKey) return;
    this.open = false;
    this.chat = { hostId: ref.hostId, backend: ref.backend, sessionKey };
    this.chatOpen = true;
  }

  /** Kept while the panel closes, so its name does not go before it does. */
  target = $state.raw<NotePanelTarget | null>(null);
  /** What a person wrote and has not left yet, by session (`noteKey`): a click on a notice turns the panel to another one. */
  readonly drafts = new Map<string, string>();
  /** The requests still on their way, by session: closing the panel takes none back. */
  readonly asking = new Map<string, SessionNudge>();

  show(target: NotePanelTarget): void {
    this.chatOpen = false;
    this.target = target;
    this.open = true;
  }
}

/** A dashboard shares one panel across all panes. A detached window owns its own. */
export interface NoteSource {
  notes: NoteCounts;
  notePanel: NotePanel;
  feed: {
    readonly hosts: readonly HostView[];
    readonly now: number;
    onNotesChanged(listener: () => void): () => void;
  };
}
