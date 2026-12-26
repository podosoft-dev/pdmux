<script lang="ts">
  import type { Snippet } from "svelte";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ChatTarget } from "../types";

  let { target, ai, ended, lead, actions, menu }: {
    target: ChatTarget;
    ai: boolean;
    ended: boolean;
    lead?: Snippet;
    actions?: Snippet;
    menu: Snippet;
  } = $props();
  const i18n = getI18n();
  const Icon = $derived(ai ? SparklesIcon : SquareTerminalIcon);
</script>

<header class="flex min-h-11 shrink-0 items-center gap-2 border-b py-1 pr-2 pl-3" data-testid="chat-head">
  {@render lead?.()}
  <Icon class="size-4 shrink-0" aria-hidden="true" />
  <div class="flex min-w-0 flex-1 items-baseline gap-2">
    <h2 class="truncate text-sm font-semibold" title={target.name}>{target.name}</h2>
    {#if target.host}<span class="text-muted-foreground min-w-0 shrink-[2] truncate text-xs" title={target.host}>{target.host}</span>{/if}
    {#if ended}<StatusChip class="h-4 shrink-0 self-center rounded-sm px-1"><span data-testid="chat-ended">{i18n.t.notes.endedSession}</span></StatusChip>{/if}
  </div>
  {@render menu()}
  {@render actions?.()}
</header>
