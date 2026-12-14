<script lang="ts">
  /**
   * A short explanation behind a word in a claim row: a tooltip on hover and focus, a Popover on
   * touch (a tooltip closes the moment the finger lifts), as `update-failure-chip.svelte` does.
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { cn } from "#lib/utils.js";

  let { trigger, children, label, testId, class: className }: { trigger: Snippet; children: Snippet; label: string; testId: string; class?: string } = $props();
  const coarse = new MediaQuery("pointer: coarse");
  /** The trigger is the word itself; on touch it is a 44px target around it. */
  const TRIGGER = $derived(cn("inline-flex shrink-0 cursor-help items-center rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 pointer-coarse:min-h-11", className));
</script>

{#if coarse.current}
  <Popover.Root>
    <Popover.Trigger class={TRIGGER} aria-label={label} data-testid={testId}>{@render trigger()}</Popover.Trigger>
    <Popover.Content side="bottom" sideOffset={4} class="bg-foreground text-background w-fit max-w-[min(24rem,calc(100vw-2rem))] border-0 p-3 text-xs leading-relaxed" onOpenAutoFocus={(event) => event.preventDefault()} data-testid={`${testId}-content`}>
      {@render children()}
    </Popover.Content>
  </Popover.Root>
{:else}
  <Tooltip.Provider delayDuration={200}>
    <Tooltip.Root>
      <Tooltip.Trigger class={TRIGGER} aria-label={label} data-testid={testId}>{@render trigger()}</Tooltip.Trigger>
      <Tooltip.Content side="bottom" sideOffset={4} class="max-w-[min(24rem,calc(100vw-2rem))] text-left leading-relaxed" data-testid={`${testId}-content`}>
        {@render children()}
      </Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>
{/if}
