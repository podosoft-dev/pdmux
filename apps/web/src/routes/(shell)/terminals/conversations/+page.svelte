<script lang="ts">
  import { page } from "$app/state";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import { Button } from "#lib/components/ui/button/index.js";
  import ConversationTabs from "#lib/conversations/ConversationTabs.svelte";
  import ConversationView from "#lib/conversations/ConversationView.svelte";
  import { revealChat } from "#lib/conversations/reveal.js";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { getI18n } from "#lib/i18n/index.js";

  const shell = useShellState();
  const i18n = getI18n();
  const copy = $derived(i18n.t.conversationNav);
  const id = $derived(page.url.searchParams.get("id") ?? undefined);
</script>

<svelte:head><title>{copy.title} · PDMux</title></svelte:head>
<div class="flex h-full min-h-0 min-w-0 flex-col" data-pdmux-region="page">
  <header class="flex h-11 shrink-0 items-center gap-2 border-b ps-2 min-[900px]:h-12">
    <Button variant={shell.layout.sidebarOpen ? "secondary" : "ghost"} size="icon"
      class="hidden size-8 shrink-0 pointer-coarse:size-11 min-[1200px]:inline-flex"
      aria-label={i18n.t.notes.toggleList} aria-pressed={shell.layout.sidebarOpen} onclick={() => shell.toggleList()}>
      <PanelLeftIcon class="size-4" aria-hidden="true" />
    </Button>
    <Button href={TERMINALS_PATH} variant="ghost" size="icon" class="size-11 shrink-0 min-[900px]:size-8 min-[900px]:pointer-coarse:size-11" aria-label={i18n.t.notes.backToTerminals}>
      <ChevronLeftIcon class="size-5 min-[900px]:size-4" aria-hidden="true" />
    </Button>
    <h1 class="truncate text-base font-semibold">{copy.title}</h1>
  </header>
  <ConversationTabs />
  {#key id}
    <ConversationView initialId={id} onTerminal={(target) => revealChat(shell, target, copy.gone)} />
  {/key}
</div>
