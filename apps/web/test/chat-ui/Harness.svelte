<script lang="ts">
  /**
   * One session's chat as the panel and the list page mount it, over what the spec answers. The notes' counts and the
   * inbox are the real ones; the fleet feed is what a spec fires (`window.chat`).
   */
  import ChatView from "../../src/lib/chat/components/chat-view.svelte";
  import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
  import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
  import type { ChatSource } from "../../src/lib/chat/chat-source";
  import type { ChatTarget } from "../../src/lib/chat/types";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";
  import FileViewer from "../../src/lib/dashboard/components/file-viewer.svelte";
  import { provideFileLinks } from "../../src/lib/dashboard/file-links.svelte";
  import { ENDED_AT, HOST, OTHER_HOST } from "./fixtures";
  import Popups from "./Popups.svelte";

  const query = new URLSearchParams(location.search);
  const listeners = { notes: new Set<() => void>(), conversations: new Set<() => void>(), seen: new Set<() => void>() };
  const on = (set: Set<() => void>) => (listener: () => void) => {
    set.add(listener);
    return () => void set.delete(listener);
  };
  const ended = query.has("ended");
  const target: ChatTarget = { hostId: HOST, backend: "tmux", sessionKey: "$1", name: query.get("name") ?? "issues", host: "build-01", ...(ended ? { endedAt: ENDED_AT } : {}) };

  let state = $state(query.get("activity") ?? "idle");
  let stale = $state(false);
  const hosts = $derived([
    { id: OTHER_HOST, label: "web-02", enabled: true, connected: true, online: !query.has("offline"), capabilities: ["files"], sharing: null, sessions: [] },
    { id: HOST, label: "build-01", enabled: true, online: true, capabilities: ["files"], connected: true, sharing: null, sessions: ended ? [] : [{ backend: "tmux", tmuxId: "$1", name: "issues", activity: { state, profile: "claude", takesPrompts: !query.has("typed") } }] },
  ]);
  const fileLinks = provideFileLinks((hostId) => hosts.find((host) => host.id === hostId) as never);
  const notes = new NoteCounts();
  const inbox = new ChatInbox();
  const feed = {
    onNotesChanged: on(listeners.notes),
    onConversationsChanged: on(listeners.conversations),
    onChatSeen: on(listeners.seen),
    get hosts() {
      return hosts as never;
    },
    get now() {
      return Date.parse("2026-12-25T06:00:00Z");
    },
    get stale() {
      return stale;
    },
  };
  const source: ChatSource = { notes, inbox, chat: new ChatPanel(), feed };
  inbox.listen(feed);
  void inbox.refresh();
  void notes.refresh();
  Object.assign(window, {
    chat: {
      fire: (kind: keyof typeof listeners) => {
        for (const listener of listeners[kind]) listener();
      },
      activity: (next: string) => (state = next),
      stale: (next: boolean) => (stale = next),
    },
  });
</script>

{#if query.has("popups")}<Popups />{/if}
<div class="bg-background text-foreground flex h-dvh min-w-0 flex-col">
  <ChatView {source} {target} head={query.get("head") !== "0"} onTerminal={query.has("terminal") ? () => (document.title = "terminal") : undefined}>
    {#snippet filterEnd()}{#if query.get("head") === "0"}<span data-testid="filter-end" class="size-7">&nbsp;</span>{/if}{/snippet}
  </ChatView>
</div>
<FileViewer viewer={fileLinks.viewer} />
