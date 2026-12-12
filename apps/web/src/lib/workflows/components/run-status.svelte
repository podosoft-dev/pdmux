<script lang="ts">
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { statusKind } from "../run-model";
  import { statusIcon } from "../status-icons";
  import { runStatusLabel } from "../wording";

  let { status }: { status: string } = $props();
  const Icon = $derived(statusIcon(status));
  const i18n = getI18n();
  // Colour says which way it went; the word says what it is.
</script>

<span class="inline-flex" data-testid="workflow-run-status" data-status={status}>
  <StatusChip kind={statusKind(status)}>
    <Icon aria-hidden="true" class={["size-3 shrink-0", status === "running" && "motion-safe:animate-spin"]} />{runStatusLabel(status, i18n.t.workflows)}
  </StatusChip>
</span>
