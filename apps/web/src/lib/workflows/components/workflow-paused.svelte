<script lang="ts">
  /**
   * That a workflow paused itself, why, the run that did it and the runs that wait: lines under its name in the list,
   * a strip under the header on its own page. Says nothing of a workflow that is on.
   */
  import CirclePauseIcon from "@lucide/svelte/icons/circle-pause";
  import { Button } from "#lib/components/ui/button/index.js";
  import { MORE_BELOW, watchMoreBelow } from "#lib/dashboard/more-below.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { pauseNote } from "../self-pause";
  import { formatFlowDateTime } from "../time.js";
  import type { WorkflowSummary } from "../types";

  let { workflow, place, onEnable }: { workflow: WorkflowSummary; place: "row" | "page"; onEnable?: () => Promise<void> } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const note = $derived(pauseNote(workflow, copy));
  let busy = $state(false);
  let why = $state<HTMLElement | null>(null);
  $effect(() => (why ? watchMoreBelow(why) : undefined));

  async function enable(): Promise<void> {
    busy = true;
    try {
      await onEnable?.();
    } finally {
      busy = false;
    }
  }
</script>

{#if note && place === "row"}
  <span class="block text-xs font-normal whitespace-normal" data-testid="workflow-row-paused">
    {#if note.paused}
      <a class="text-status-warning inline-flex max-w-full items-center gap-1 font-medium underline-offset-4 hover:underline pointer-coarse:min-h-11" href={note.paused.runHref} title={copy.selfPause.openRun}><CirclePauseIcon class="size-3.5 shrink-0" aria-hidden="true" />{copy.selfPause.title}</a>
      <span class="text-muted-foreground line-clamp-2 break-words" data-testid="workflow-row-pause-reason">{note.paused.reason}</span>
    {/if}
    {#if note.held}<span class="text-muted-foreground block break-words" data-testid="workflow-row-held">{note.held}</span>{/if}
  </span>
{:else if note}
  <section class="bg-card flex min-w-0 shrink-0 flex-wrap items-start gap-x-4 gap-y-2 border-b px-3 py-2" data-testid="workflow-paused">
    <div class="grid min-w-0 flex-1 basis-64 gap-1">
      {#if note.paused}
        <h2 class="text-status-warning flex min-w-0 items-center gap-1.5 text-sm font-medium"><CirclePauseIcon class="size-4 shrink-0" aria-hidden="true" />{copy.selfPause.title}</h2>
        <!-- At most five lines: the page under it is a canvas, and the reason can be as long as a screen of a phone. -->
        <p bind:this={why} class="max-h-25 overflow-y-auto overscroll-contain text-sm break-words whitespace-pre-line select-text {MORE_BELOW}" data-testid="workflow-pause-reason"><span class="block">{note.paused.reason}</span></p>
        <p class="text-muted-foreground text-xs break-words tabular-nums" data-testid="workflow-pause-since">{fmt(copy.selfPause.since, { time: formatFlowDateTime(note.paused.at, i18n.locale) })}</p>
      {/if}
      {#if note.held}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-pause-held">{note.held}</p>{/if}
    </div>
    {#if note.paused}
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" class="pointer-coarse:h-11" href={note.paused.runHref} data-testid="workflow-pause-run">{copy.selfPause.openRun}</Button>
        {#if onEnable}<Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={busy} onclick={enable} data-testid="workflow-pause-enable">{copy.selfPause.enable}</Button>{/if}
      </div>
    {/if}
  </section>
{/if}
