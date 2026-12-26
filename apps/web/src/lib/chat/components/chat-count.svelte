<script lang="ts">
  /**
   * The number at a session's chat: the messages I have not seen. Neutral, in the colour of what it sits on;
   * the attention badge only while the session's AI waits for an answer (`chatMark`).
   */
  import AttentionCount from "#lib/dashboard/components/attention-count.svelte";
  import { cn } from "#lib/utils.js";
  import { figure } from "../model";

  let { count, waiting = false, class: className }: { count: number; waiting?: boolean; class?: string } = $props();
</script>

{#if count > 0}
  {#if waiting}
    <AttentionCount {count} class={cn("h-4 min-w-4", className)} aria-hidden="true" data-pdmux-chat-count="waiting" />
  {:else}
    <span
      class={cn("inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,currentColor_12%,transparent)] px-1 text-2xs leading-none font-semibold tabular-nums", className)}
      aria-hidden="true"
      data-pdmux-chat-count="unseen">{figure(count)}</span>
  {/if}
{/if}
