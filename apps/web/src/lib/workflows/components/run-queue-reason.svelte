<script lang="ts">
  /** Why a queued run is not running yet, in one sentence; nothing when it has no reason. */
  import HourglassIcon from "@lucide/svelte/icons/hourglass";
  import { getI18n } from "#lib/i18n/index.js";
  import { queueReasonSentence } from "../run-queue-reason";
  import type { WorkflowRunView } from "../types";

  let { run, compact = false }: { run: Pick<WorkflowRunView, "queueReason">; compact?: boolean } = $props();

  const i18n = getI18n();
  const sentence = $derived(queueReasonSentence(run.queueReason, i18n.t.workflows));
</script>

{#if sentence}
  <p class={["text-muted-foreground flex min-w-0 items-start gap-1.5 break-words", compact ? "text-xs" : "text-sm"]} data-testid="workflow-run-queue-reason">
    <HourglassIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span class="min-w-0">{sentence}</span>
  </p>
{/if}
