<script lang="ts">
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { statusIcon } from "../status-icons";
  import { stepKind } from "../run-model";

  /**
   * `compact`: the icon alone, the word kept as the chip's accessible name and its tooltip. `iconWhenNarrow`: the same
   * below the width where a page stands in two columns; there the word is read out, not drawn. `byItself`: the step waits
   * for something nobody has to answer (`waitsByItself`), so "Waiting" is not drawn in the colour that calls a person.
   */
  let { status, compact = false, iconWhenNarrow = false, byItself = false }: { status: string; compact?: boolean; iconWhenNarrow?: boolean; byItself?: boolean } = $props();
  const Icon = $derived(statusIcon(status));
  const i18n = getI18n();
  // The run's chip colours, and the word beside it: colour alone says nothing.
  const word = $derived((i18n.t.workflows.stepStatus as Record<string, string>)[status] ?? status);
</script>

<span class="inline-flex" data-testid="workflow-step-status" data-status={status} data-compact={compact ? "" : undefined} title={iconWhenNarrow ? word : undefined}>
  <StatusChip kind={stepKind(status, byItself)}>
    {#if compact}
      <span class="inline-flex" role="img" aria-label={word} title={word}><Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} /></span>
    {:else}
      <Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} />{#if iconWhenNarrow}<span class="max-[899px]:sr-only">{word}</span>{:else}{word}{/if}
    {/if}
  </StatusChip>
</span>
