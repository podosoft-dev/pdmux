<script lang="ts">
  /**
   * The window's real panel with the real chat in it, beside a pane of the terminals. The spec says what the host runs,
   * which pane has the focus, which chat is opened and when the person is on another page (`window.panel`).
   */
  import { untrack } from "svelte";
  import type { ChatPin } from "@pdmux/core";
  import ChatPanelView from "../../src/lib/chat/components/chat-panel.svelte";
  import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
  import { ChatPanel, type PanelPlace } from "../../src/lib/chat/chat-panel.svelte";
  import type { ChatSource } from "../../src/lib/chat/chat-source";
  import type { ChatTarget } from "../../src/lib/chat/types";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";
  import FileViewer from "../../src/lib/dashboard/components/file-viewer.svelte";
  import { provideFileLinks } from "../../src/lib/dashboard/file-links.svelte";
  import { HOST } from "./fixtures";

  type Session = { tmuxId: string; name: string; createdAt: number };
  const none = (): (() => void) => () => undefined;
  const session = (sessionKey: string, name: string): ChatTarget => ({ hostId: HOST, backend: "tmux", sessionKey, name, host: "build-01" });
  let sessions = $state.raw<Session[]>([]);
  /** The panes, by the names they were saved with: a session that ended keeps its own. */
  const panes: Record<string, string> = { $1: "deploy", $2: "logs" };
  let pane = $state("$1");
  let away = $state(false);
  let saved = $state.raw<{ open: boolean; pin: ChatPin | null }>({ open: true, pin: null });

  const hosts = $derived([{
    id: HOST, label: "build-01", enabled: true, online: true, capabilities: ["files"], connected: true, sharing: null,
    sessions: sessions.map((one) => ({ backend: "tmux", attached: 0, windows: 1, ...one, activity: { state: "idle", profile: "claude" } })),
  }]);
  const fileLinks = provideFileLinks((hostId) => hosts.find((host) => host.id === hostId) as never);
  /** Each person signed in to the desktop app has a panel (`ShellState.chat`). */
  const people: Record<string, ChatPanel> = { first: new ChatPanel() };
  let chat = $state.raw(people.first!);
  const source: ChatSource = {
    notes: new NoteCounts(),
    inbox: new ChatInbox(),
    get chat() { return chat; },
    feed: { get hosts() { return hosts as never; }, now: Date.parse("2026-12-25T06:00:00Z"), onNotesChanged: none, onConversationsChanged: none, onChatSeen: none },
  };
  // From here on as the shell's layout and the terminals' page do it.
  const place: PanelPlace = {
    get open() { return saved.open; },
    get pin() { return saved.pin; },
    setOpen: (open) => (saved = { ...saved, open }),
    setPin: (pin) => (saved = { ...saved, pin }),
  };
  $effect.pre(() => {
    chat.place = away ? null : place;
  });
  $effect.pre(() => {
    void away;
    untrack(() => chat.leave());
  });
  $effect(() => {
    if (away) return;
    const target = session(pane, sessions.find((one) => one.tmuxId === pane)?.name ?? panes[pane]!);
    const following = chat;
    untrack(() => following.follow(target));
  });
  Object.assign(window, {
    panel: {
      report: (now: Session[]) => void (sessions = now),
      focus: (key: string) => void (pane = key),
      show: (key: string, name: string) => chat.show(session(key, name)),
      open: () => chat.openHere(),
      away: (now: boolean) => void (away = now),
      person: (name: string) => void (chat = people[name] ??= new ChatPanel()),
      saved: () => saved.pin && [saved.pin.sessionKey, saved.pin.createdAt],
    },
  });
</script>

<div class="bg-background text-foreground grid h-dvh min-w-0"><ChatPanelView {source} /></div>
<FileViewer viewer={fileLinks.viewer} />
