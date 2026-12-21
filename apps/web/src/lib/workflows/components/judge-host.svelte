<script lang="ts">
  /**
   * The host a judge chose, why, and which ones it could choose from. The reason is a model's, written after reading what may be
   * an issue's text: it is drawn as text, never as markup or a link.
   */
  import { getI18n } from "#lib/i18n/index.js";
  import type { JudgeHostView } from "../judge-host";

  let { view }: { view: JudgeHostView } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.judgeHost);
</script>

<section class="grid min-w-0 gap-1 text-xs" data-testid="workflow-judge-host">
  <p class="flex min-w-0 flex-wrap gap-x-1.5 text-sm">
    <span class="text-muted-foreground shrink-0">{copy.chosen}</span><bdi class="min-w-0 font-medium wrap-anywhere" data-testid="workflow-judge-host-name">{view.host}</bdi>
  </p>
  {#if view.alone}<p class="break-words" data-testid="workflow-judge-host-alone">{copy.alone}</p>{/if}
  {#if view.reason}<p class="min-w-0 whitespace-pre-wrap wrap-anywhere select-text" dir="auto" data-testid="workflow-judge-host-reason">{view.reason}</p>{/if}
  {#if !view.alone && view.offered.length > 0}
    <div class="flex min-w-0 flex-wrap gap-x-1.5 gap-y-0.5" data-testid="workflow-judge-host-offered">
      <span class="text-muted-foreground">{copy.from}</span>
      <ul class="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {#each view.offered as name, index (index)}<li class="min-w-0"><bdi class="wrap-anywhere">{name}</bdi></li>{/each}
        {#if view.more}<li class="text-muted-foreground">{view.more}</li>{/if}
      </ul>
    </div>
  {/if}
</section>
