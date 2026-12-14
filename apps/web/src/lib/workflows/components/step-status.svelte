<script lang="ts">
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { statusIcon } from "../status-icons";
  import { statusKind } from "../run-model";

  /** `compact`: the icon alone, the word kept as the chip's accessible name and its tooltip. */
  let { status, compact = false }: { status: string; compact?: boolean } = $props();
  const Icon = $derived(statusIcon(status));
  const i18n = getI18n();
  // The run's chip colours, and the word beside it: colour alone says nothing.
  const word = $derived((i18n.t.workflows.stepStatus as Record<string, string>)[status] ?? status);
</script>

<span class="inline-flex" data-testid="workflow-step-status" data-status={status} data-compact={compact ? "" : undefined}>
  <StatusChip kind={statusKind(status)}>
    {#if compact}
      <span class="inline-flex" role="img" aria-label={word} title={word}><Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} /></span>
    {:else}
      <Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} />{word}
    {/if}
  </StatusChip>
</span>
