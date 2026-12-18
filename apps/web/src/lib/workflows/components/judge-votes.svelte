<script lang="ts">
  /**
   * What a judge asked several times was answered, and how that came out.
   *
   * ⚠ A MODEL WROTE THE REASONS, after reading what may be an issue's text: they are drawn as text, never as markup or a link.
   */
  import type { JudgeVotesView } from "../judge-votes";

  let { view }: { view: JudgeVotesView } = $props();
</script>

<div class="grid min-w-0 gap-1 text-xs" data-testid="workflow-judge-votes">
  <p class="font-medium wrap-anywhere" data-testid="workflow-judge-votes-summary">{view.summary}</p>
  {#if view.unanswered}<p class="text-muted-foreground wrap-anywhere" data-testid="workflow-judge-votes-unanswered">{view.unanswered}</p>{/if}
  <ol class="grid min-w-0 gap-1">
    {#each view.answers as answer, index (index)}
      <li class="grid min-w-0 gap-0.5" data-testid="workflow-judge-vote">
        <p class="flex min-w-0 gap-2"><span class="text-muted-foreground tabular-nums">#{index + 1}</span><span class={["min-w-0 wrap-anywhere", answer.name === answer.choice && "font-mono"]}>{answer.name}</span></p>
        {#if answer.reason}<p class="text-muted-foreground min-w-0 whitespace-pre-wrap wrap-anywhere select-text" dir="auto">{answer.reason}</p>{/if}
      </li>
    {/each}
  </ol>
</div>
