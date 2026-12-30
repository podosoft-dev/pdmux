import type { HostView } from "../../src/lib/dashboard/types";
import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";

/** What a spec says about the panel's host and the fixture's first session on it; the rest stays as it was. */
export interface HostState {
  os?: string;
  distributionId?: string;
  iconMode?: string;
  iconKey?: string;
  iconImageId?: string;
  connected?: boolean;
  online?: boolean;
  label?: string;
  lastSeenAt?: string;
  sharing?: unknown;
  /** Another server's host in the desktop app. */
  origin?: unknown;
  session?: Partial<HostView["sessions"][number]>;
}

/** The shell the notes' screens read, with no server behind it: its real counts and panel, and a change only when the test announces one. */
const listeners = new Set<() => void>();
const noticed = new Set<() => void>();
const talked = new Set<() => void>();
const seen = new Set<() => void>();
const hear = (set: Set<() => void>) => (listener: () => void): (() => boolean) => {
  set.add(listener);
  return () => set.delete(listener);
};
const notes = new NoteCounts();
/** `pane`: the first session's pane is in the grid; `focus`: it is also the focused one, so its row is the selected one. */
const asked = new URLSearchParams(location.search);
const paned = asked.has("pane");
const layout = $state({ sidebarOpen: true, mode: "single", focusId: asked.has("focus") ? "p1" : null, slots: paned ? [{ id: "p1", hostId: "11111111-1111-4111-8111-111111111111", kind: "attach", session: "checkout-api", backend: "tmux", tmuxId: "$3" }] : [] });
/** What the panel's host reports: the sessions of the fixture that run on it, and what the spec says of it. */
let tmuxIds = $state.raw(["$3", "$5"]);
let given = $state.raw<HostState>(JSON.parse(new URLSearchParams(location.search).get("host") ?? "{}") as HostState);
const NAMES: Record<string, string> = { $3: new URLSearchParams(location.search).get("name") ?? "checkout-api", $5: "fix-42-coupon" };
const hosts = $derived([
  {
    id: "11111111-1111-4111-8111-111111111111",
    label: given.label ?? "build-01",
    lastSeenAt: given.lastSeenAt,
    os: given.os, distributionId: given.distributionId, iconMode: given.iconMode, iconKey: given.iconKey, iconImageId: given.iconImageId,
    enabled: true,
    online: given.online ?? true,
    connected: given.connected ?? true,
    sharing: given.sharing,
    origin: given.origin,
    sessions: tmuxIds.map((tmuxId) => ({ name: NAMES[tmuxId] ?? tmuxId, backend: "tmux", tmuxId, attached: 1, ...(tmuxId === "$3" ? given.session : {}) })),
  } as unknown as HostView,
]);
const shell = {
  feed: {
    // Ten minutes after the newest note of the fixture, on one clock whatever the machine's says.
    now: Date.parse("2026-12-18T02:10:00Z"),
    get hosts() {
      return hosts;
    },
    onNotesChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onConversationsChanged: hear(talked),
    onChatSeen: hear(seen),
    onNotificationsChanged(listener: () => void): () => void {
      noticed.add(listener);
      return () => noticed.delete(listener);
    },
    keepStreamWhileHidden: (): boolean => false,
    refresh: async (): Promise<void> => undefined,
  },
  layout,
  listFloating: false,
  notes,
  inbox: new ChatInbox(),
  chat: new ChatPanel(),
  revealPane(index: number): void { document.documentElement.dataset.revealed = String(index); },
  toggleList(): void {
    layout.sidebarOpen = !layout.sidebarOpen;
  },
};
notes.listen(shell.feed);
void notes.refresh();
void shell.inbox.refresh();
export const useShellState = (): typeof shell => shell;
addEventListener("notes-changed", () => {
  listeners.forEach((listener) => listener());
  void shell.inbox.refresh();
});
addEventListener("chat-seen", () => {
  seen.forEach((listener) => listener());
  void shell.inbox.refresh();
});
addEventListener("notifications-changed", () => noticed.forEach((listener) => listener()));
addEventListener("host-reported", (event) => (tmuxIds = (event as CustomEvent<string[]>).detail));
addEventListener("host-state", (event) => (given = (event as CustomEvent<HostState>).detail));
