import type { HostView } from "#lib/dashboard/types.js";
import type { NoteCounts } from "#lib/notes/notes-counts.svelte.js";
import type { ChatFeed, ChatInbox } from "./chat-inbox.svelte";
import type { ChatPanel } from "./chat-panel.svelte";

/** What a window gives its chat. The shell's state is one; a detached terminal window makes its own. */
export interface ChatSource {
  /** What the sessions have not read, and which take no notes. */
  notes: NoteCounts;
  /** What this person has not seen. */
  inbox: ChatInbox;
  chat: ChatPanel;
  feed: ChatFeed & {
    readonly hosts: readonly HostView[];
    readonly now: number;
    /** The server is out of reach, where the window knows. */
    readonly stale?: boolean;
  };
}
