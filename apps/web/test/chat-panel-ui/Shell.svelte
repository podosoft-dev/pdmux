<script lang="ts">
  /**
   * The shell's grid as `(shell)/+layout.svelte` marks it up, with the real panel, toolbar and terminal grid. What the
   * layout and the terminal page decide from state (the grid's attributes, the place the panel is kept in, the pane it
   * follows) is done here with the same functions.
   */
  import { untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { EchoTerminalAdapter, SplitHandle, TerminalGrid } from "@pdmux/ui";
  import { SHELL_STACKED_QUERY, defaultLayout, focusSlot, setChatOpen, setChatPin, toggleDock, type TerminalLayout } from "@pdmux/core";
  import "@xterm/xterm/css/xterm.css";
  import ChatPanelView from "../../src/lib/chat/components/chat-panel.svelte";
  import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
  import { ChatPanel, type PanelPlace } from "../../src/lib/chat/chat-panel.svelte";
  import type { ChatSource } from "../../src/lib/chat/chat-source";
  import { followedSlot, paneTarget } from "../../src/lib/chat/pane-target";
  import LayoutPresetMenu from "../../src/lib/dashboard/components/layout-preset-menu.svelte";
  import TerminalToolbar from "../../src/lib/dashboard/components/terminal-toolbar.svelte";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  import { uiTranslate } from "../../src/lib/dashboard/ui-i18n";
  import { getI18n } from "../../src/lib/i18n/index.js";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";

  const query = new URLSearchParams(location.search);
  const i18n = getI18n();
  const t = $derived(uiTranslate(i18n.t));
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, false);
  /** `pageOnly`: a page that is not the terminals. */
  const pageOnly = query.has("pageOnly");
  const HOST = "11111111-1111-4111-8111-111111111111";
  const hosts = [{ id: HOST, name: "build-01", online: true }];
  const names = ["checkout-api", "deploy", "fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice", "bare"];
  const slots = names.map((session, index) =>
    index === 3
      ? { id: `p${index}`, hostId: HOST, kind: "shell" as const, session: null }
      : { id: `p${index}`, hostId: HOST, kind: "attach" as const, session, backend: "tmux" as const, tmuxId: `$${index + 1}` });

  let layout = $state<TerminalLayout>({
    ...defaultLayout(),
    mode: stacked.current ? "tab" : "split4",
    focusId: "p0",
    slots: stacked.current ? slots.slice(0, 1) : slots,
    dockOpen: query.has("dockOpen"),
    filesOpen: false,
    chatOpen: query.has("chatOpen"),
    chatPin: query.has("pinned") ? { hostId: HOST, backend: "tmux", sessionKey: "$2", name: "deploy" } : null,
  });

  const chat = new ChatPanel();
  // What the hosts report, as the spec sends it.
  let reports = $state.raw<ChatSource["feed"]["hosts"]>([]);
  addEventListener("report", (event) => (reports = (event as CustomEvent<ChatSource["feed"]["hosts"]>).detail));
  const none = (): (() => void) => () => undefined;
  const source: ChatSource = {
    notes: new NoteCounts(),
    inbox: new ChatInbox({ unseen: async () => ({ sessions: [], asOf: new Date().toISOString() }), seen: async () => undefined, seenAll: async () => undefined }),
    chat,
    feed: { get hosts() { return reports; }, now: Date.now(), onNotesChanged: none, onConversationsChanged: none, onChatSeen: none },
  };
  const place: PanelPlace = {
    get open() { return layout.chatOpen; },
    get pin() { return layout.chatPin; },
    setOpen: (open) => (layout = setChatOpen(layout, open)),
    setPin: (pin) => (layout = setChatPin(layout, pin)),
  };
  $effect.pre(() => {
    chat.place = !stacked.current && !pageOnly ? place : null;
  });
  $effect(() => {
    const target = paneTarget(followedSlot(layout.slots, layout.focusId), "build-01", "shell");
    untrack(() => chat.follow(target));
  });
  const dockOpen = $derived(pageOnly ? !stacked.current && chat.open : layout.dockOpen || layout.filesOpen || layout.chatOpen);
  // What a notice's "open" does on any page.
  addEventListener("show-chat", (event) => chat.show({ hostId: HOST, backend: "tmux", sessionKey: "$2", name: "deploy", host: "build-01", ...((event as CustomEvent<{ chat?: string } | null>).detail ?? {}) }));
  // The saved panels, for the spec.
  $effect(() => {
    document.body.dataset.layout = JSON.stringify({ dockOpen: layout.dockOpen, filesOpen: layout.filesOpen, chatOpen: layout.chatOpen, chatPin: layout.chatPin?.sessionKey ?? null });
  });
  const adapter = new EchoTerminalAdapter();
</script>

<Tooltip.Provider>
  <main
    class="pdmux pdmux-shell bg-background text-foreground"
    data-pdmux-shell={stacked.current ? "stacked" : "wide"}
    data-sidebar={pageOnly || query.has("listClosed") ? "hidden" : "open"}
    data-dock={dockOpen ? "open" : "closed"}
    data-view={pageOnly ? "page" : "terminal"}
    style="--pdmux-rail:56px;--pdmux-left:232px;--pdmux-dock-top:{matchMedia("(pointer: coarse)").matches ? 48 : 40}px;--pdmux-right:{layout.dockWidth}px"
  >
    {#if stacked.current}
      <header data-pdmux-region="phone-head" class="border-line-soft h-12 items-center justify-between border-b px-3 text-sm">
        <b>checkout-api</b>
        <button type="button" data-testid="phone-chat" onclick={() => (chat.open ? chat.close() : chat.openHere())}>chat</button>
      </header>
    {:else}
      <nav data-pdmux-rail class="border-line-soft border-r"></nav>
      <aside data-pdmux-sidebar class="border-line-soft border-r p-2 text-sm">sessions</aside>
    {/if}
    {#if pageOnly}
      <div data-pdmux-region="page" class="flex-col p-4"><h1>Hosts</h1></div>
    {:else}
      <div class="pdmux pdmux-panel" data-pdmux-region="terminal">
        {#if !stacked.current}
          <TerminalToolbar
            {layout} page={0} pages={Number(query.get("pages") ?? 1)} listOpen={!query.has("listClosed")}
            relayStatus={query.has("reconnecting") ? "reconnecting" : "connected"}
            onMode={() => undefined} onPage={() => undefined} onToggleSidebar={() => undefined}
            onToggleDock={() => (layout = toggleDock(layout))} onToggleFiles={() => undefined} onAdd={() => undefined}
            chatOpen={chat.open} chatCount={Number(query.get("count") ?? 0)}
            onToggleChat={() => (chat.open ? chat.close() : chat.openHere())}
          >
            {#snippet layoutMenu()}
              <LayoutPresetMenu presets={[]} active="default" onSwitch={async () => undefined} onCreate={async () => undefined} onRename={async () => undefined} onDelete={async () => undefined} />
            {/snippet}
            {#snippet trailing()}
              <!-- The approval inbox's button, as large as the real one. -->
              <button type="button" class="size-8 pointer-coarse:size-11" data-testid="inbox-stand-in">!</button>
            {/snippet}
          </TerminalToolbar>
        {/if}
        <TerminalGrid {layout} {hosts} {adapter} {t} onFocus={(id: string) => (layout = focusSlot(layout, id))} onZoom={(id: string) => (layout = focusSlot(layout, id))} />
      </div>
      <SplitHandle invert {t} onDrag={() => undefined} onCommit={() => undefined} />
      <div class="pdmux pdmux-dock-column" data-pdmux-region="dock">
        {#if layout.dockOpen}
          <div class="overflow-auto p-2 text-sm" data-testid="fake-dock">
            {#each Array.from({ length: 80 }, (_, index) => index) as commit (commit)}<p>commit {commit}</p>{/each}
          </div>
        {/if}
      </div>
    {/if}
    <ChatPanelView {source} />
    {#if stacked.current}
      <div data-pdmux-region="tabs" class="border-line-soft h-14 border-t text-center text-sm">tabs</div>
    {/if}
  </main>
</Tooltip.Provider>
