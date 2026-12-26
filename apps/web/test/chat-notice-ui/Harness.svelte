<script lang="ts">
  /** A grid of panes with the app's head buttons and the chat's previews, the shell's arrivals and notices. */
  import { onMount } from "svelte";
  import { Portal } from "bits-ui";
  import { EchoTerminalAdapter, TerminalGrid, type TerminalPaneActionContext } from "@pdmux/ui";
  import { gridHosts } from "../../src/lib/dashboard/map";
  import TerminalPaneActions from "../../src/lib/dashboard/components/terminal-pane-actions.svelte";
  import ChatArrivals from "../../src/lib/chat/components/chat-arrivals.svelte";
  import ChatPanelView from "../../src/lib/chat/components/chat-panel.svelte";
  import PanePreview from "../../src/lib/chat/components/pane-preview.svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  import { hosts, shell } from "./shell.svelte.ts";

  const query = new URLSearchParams(location.search);
  const phone = innerWidth < 600;
  const adapter = new EchoTerminalAdapter();
  const grid = gridHosts(hosts);
  const none = (): void => undefined;
  const dark = { background: "#1f1f1f", foreground: "#d4d4d4", dark: true };
  const light = { background: "#ffffff", foreground: "#1f1f1f", dark: false };
  onMount(() => void shell.inbox.refresh());
</script>

{#snippet paneActions(actions: TerminalPaneActionContext)}
  {#if phone}
    {#if actions.slot.id === "p1"}
      <Portal to="#pdmux-phone-pane-actions"><TerminalPaneActions {actions} source={shell} host={hosts[0]} slim compact onRenameSession={none} onEditPresentation={none} /></Portal>
    {/if}
  {:else}
    <TerminalPaneActions {actions} source={shell} host={hosts[0]} slim onRenameSession={none} onEditPresentation={none} />
  {/if}
{/snippet}
{#snippet paneNotice(actions: TerminalPaneActionContext)}<PanePreview source={shell} paneSlot={actions.slot} />{/snippet}

<Tooltip.Provider>
  <div class="pdmux bg-background text-foreground flex h-dvh min-w-0 flex-col" data-testid="part">
    {#if phone}
      <header class="flex h-12 shrink-0 items-center justify-between border-b ps-3">
        <span class="text-sm font-medium">issues</span>
        <span class="flex shrink-0 items-center" id="pdmux-phone-pane-actions"></span>
      </header>
    {/if}
    <div class="flex min-h-0 flex-1">
    <div class="pdmux pdmux-panel min-w-0 flex-1" style={query.has("width") ? `max-width:${query.get("width")}px` : undefined}>
      <TerminalGrid
        layout={phone ? { ...shell.layout, mode: "tab", page: 0 } : shell.layout}
        hosts={grid}
        {adapter}
        sweepMs={0}
        slab={phone || query.has("flat") ? false : query.has("dark") ? dark : light}
        paneClickAction="focus"
        connectionLost={query.has("lost")}
        transport={query.has("reconnecting") ? "reconnecting" : "open"}
        {paneActions}
        {paneNotice}
        onZoom={none}
        onFocus={none}
        onScrollback={none}
        onDetach={none}
        onClose={none}
      />
    </div>
    <!-- `chat`: the real panel beside the panes, over the routes the spec answers. -->
    {#if query.has("chat")}<ChatPanelView source={shell} />{/if}
    </div>
  </div>
</Tooltip.Provider>
<ChatArrivals />
<Toaster />
