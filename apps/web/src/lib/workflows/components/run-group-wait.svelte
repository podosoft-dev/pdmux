<script lang="ts">
  /**
   * What a run that stands in line for its lock group waits for: the runs ahead, each a link (for somebody the run is
   * shared with only how many), how long it has waited and until when it will. On the run's page a person who may change the run can start it without waiting.
   */
  import HourglassIcon from "@lucide/svelte/icons/hourglass";
  import { Button } from "#lib/components/ui/button/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { groupWaitOf } from "../lock-group";
  import { formatElapsed } from "../run-model";
  import { formatFlowDateTime } from "../time.js";
  import { runStatusLabel } from "../wording";
  import type { WorkflowRunView } from "../types";

  let { run, now, busy = false, onStart }: { run: WorkflowRunView; now: number; busy?: boolean; onStart?: () => Promise<boolean> } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const wait = $derived(groupWaitOf(run, copy));
  let asking = $state(false);
</script>

{#if wait}
  <section class={["grid min-w-0 shrink-0 gap-2", onStart !== undefined && "bg-card rounded-lg border p-3"]} data-testid="workflow-run-group-wait">
    <p class="flex min-w-0 items-start gap-1.5 text-sm font-medium"><HourglassIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{wait.title}</span></p>
    {#if wait.ahead.length > 0}
      <div class="grid min-w-0 gap-1 text-xs">
        <p class="text-muted-foreground">{copy.groupWait.ahead}</p>
        <ul class="grid min-w-0 gap-1" data-testid="workflow-run-group-ahead">
          {#each wait.ahead as ahead (ahead.runId)}
            <li class="min-w-0"><a class="inline-flex max-w-full min-w-0 items-center gap-1.5 underline-offset-4 hover:underline pointer-coarse:min-h-11" href={`/workflows/runs/${encodeURIComponent(ahead.runId)}`}><span class="min-w-0 truncate font-medium">{ahead.name}</span><span class="text-muted-foreground shrink-0">{runStatusLabel(ahead.status, copy)}</span></a></li>
          {/each}
        </ul>
        {#if wait.more > 0}<p class="text-muted-foreground">{fmt(copy.groupWait.more, { count: wait.more })}</p>{/if}
      </div>
    {:else if wait.unnamed}
      <p class="text-muted-foreground text-xs tabular-nums" data-testid="workflow-run-group-ahead-count">{wait.unnamed}</p>
    {/if}
    <p class="text-muted-foreground text-xs break-words tabular-nums" data-testid="workflow-run-group-waited">
      {fmt(copy.groupWait.waited, { time: formatElapsed(Math.max(0, now - wait.sinceMs), copy.elapsed) })}
      {#if wait.expiresAt}{fmt(copy.groupWait.until, { time: formatFlowDateTime(wait.expiresAt, i18n.locale) })}{/if}
    </p>
    {#if onStart}
      <Button variant="outline" size="sm" class="w-fit pointer-coarse:h-11" disabled={busy} onclick={() => (asking = true)} data-testid="workflow-run-start-now">{copy.groupWait.startNow}</Button>
      <ConfirmDialog bind:open={asking} title={copy.groupWait.startTitle} warning={copy.groupWait.startWarning} confirmLabel={copy.groupWait.startNow} tone="default" testId="workflow-run-start-now-confirm" onConfirm={onStart} />
    {/if}
  </section>
{/if}
