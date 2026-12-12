<script lang="ts">
  /**
   * A failed or rolled-back agent update, in one word for a table row (2026-12 review: every row
   * of a real fleet printed the whole 90-character sentence in red and grew two lines high).
   * The sentence is the chip's explanation — a tooltip on hover and focus, a Popover on touch,
   * as `info-hint.svelte` does — and the host page gives it its own line.
   */
  import { MediaQuery } from "svelte/reactivity";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import StatusChip from "#lib/components/status-chip.svelte";

  let { word, sentence, testId }: { word: string; sentence: string; testId?: string } = $props();
  const coarse = new MediaQuery("pointer: coarse");
  /** The trigger is the chip itself: a button that looks like the status chip it carries. */
  const TRIGGER = "inline-flex shrink-0 cursor-help rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
</script>

{#snippet chip()}
  <StatusChip kind="danger"><span class="whitespace-nowrap">{word}</span></StatusChip>
{/snippet}

{#if coarse.current}
  <Popover.Root>
    <Popover.Trigger class={TRIGGER} data-pdmux-update-chip data-testid={testId}>{@render chip()}</Popover.Trigger>
    <Popover.Content side="bottom" sideOffset={4} class="bg-foreground text-background w-fit max-w-[min(24rem,calc(100vw-2rem))] border-0 p-3 text-xs leading-relaxed" onOpenAutoFocus={(event) => event.preventDefault()} data-pdmux-update-chip-content>
      {sentence}
    </Popover.Content>
  </Popover.Root>
{:else}
  <Tooltip.Provider delayDuration={200}>
    <Tooltip.Root>
      <Tooltip.Trigger class={TRIGGER} data-pdmux-update-chip data-testid={testId}>{@render chip()}</Tooltip.Trigger>
      <Tooltip.Content side="bottom" sideOffset={4} class="max-w-[min(24rem,calc(100vw-2rem))] text-left leading-relaxed" data-pdmux-update-chip-content>
        {sentence}
      </Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>
{/if}
