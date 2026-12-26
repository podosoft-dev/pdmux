/** The shell the page reads, with no server behind it: its real counts, inbox and panel, and a change only when a test announces one. */
import { MediaQuery } from "svelte/reactivity";
import { SHELL_OVERLAY_QUERY } from "@pdmux/core";
import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";
import { HOST } from "../chat-ui/fixtures";

const listeners = { notes: new Set<() => void>(), conversations: new Set<() => void>(), seen: new Set<() => void>() };
const on = (set: Set<() => void>) => (listener: () => void) => {
  set.add(listener);
  return () => void set.delete(listener);
};
const session = (tmuxId: string, name: string, createdAt: number) => ({ backend: "tmux", tmuxId, name, createdAt, activity: { state: "idle", profile: "claude" } });
/** What a test sets before the page loads: how the host is known then, and the session that only the next read of the hosts has. */
const first = (window as unknown as { hostAtFirst?: { online?: boolean; stale?: boolean; sessions?: [tmuxId: string, name: string][]; next?: [tmuxId: string, name: string] } }).hostAtFirst ?? {};
const online = first.online !== false;
let sessions = $state.raw([session("$1", "issues", 1), ...(first.sessions ?? []).map(([tmuxId, name]) => session(tmuxId, name, 1))]);
const hosts = $derived([{ id: HOST, label: "build-01", enabled: true, online, connected: online, sharing: null, sessions }]);
const feed = {
  onNotesChanged: on(listeners.notes),
  onConversationsChanged: on(listeners.conversations),
  onChatSeen: on(listeners.seen),
  get hosts() {
    return hosts as never;
  },
  get stale() {
    return first.stale === true;
  },
  async refresh(): Promise<void> {
    await Promise.resolve();
    if (first.next) sessions = [...sessions, session(first.next[0], first.next[1], 2)];
  },
  get now() {
    return Date.parse("2026-12-25T06:00:00Z");
  },
};
const notes = new NoteCounts();
const inbox = new ChatInbox();
const layout = $state({ sidebarOpen: true, slots: [] as never[] });
const overlay = new MediaQuery(SHELL_OVERLAY_QUERY, false);
const shell = {
  feed,
  notes,
  inbox,
  chat: new ChatPanel(),
  get layout() {
    return layout;
  },
  get overlay() {
    return overlay.current;
  },
  toggleList(): void {
    layout.sidebarOpen = !layout.sidebarOpen;
  },
};
inbox.listen(feed);
void inbox.refresh();
void notes.refresh();
const reported = (): void => shell.chat.reported(hosts as never);
reported();
Object.assign(window, {
  chat: {
    fire: (kind: keyof typeof listeners) => {
      for (const listener of listeners[kind]) listener();
    },
    /** What the host says it runs from now on: one session with this tmux id, or none. */
    report: (tmuxId: string | null, name: string, createdAt: number) => {
      sessions = tmuxId ? [session(tmuxId, name, createdAt)] : [];
      reported();
    },
  },
});
export const useShellState = (): typeof shell => shell;
