<script lang="ts">
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { statusIcon } from "../status-icons";
  import { statusKind } from "../run-model";

  let { status }: { status: string } = $props();
  const Icon = $derived(statusIcon(status));
  const i18n = getI18n();
  // The run's chip colours, and the word beside it: colour alone says nothing.
</script>

<span class="inline-flex" data-testid="workflow-step-status" data-status={status}>
  <StatusChip kind={statusKind(status)}>
    <Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} />{(i18n.t.workflows.stepStatus as Record<string, string>)[status] ?? status}
  </StatusChip>
</span>
