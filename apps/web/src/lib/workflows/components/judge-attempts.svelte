<script lang="ts">
  /**
   * Why a judge step gave no usable answer, the answer that was not used, and the attempts before it: what a person looks up
   * afterwards. It stands by itself so that every place that runs a judge shows the same.
   *
   * ⚠ A MODEL WROTE THE ANSWER, after reading what may be an issue's text: it is drawn as text, never as markup or a link, and
   * the sentence above it says the run did not follow it.
   */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { earlierAttempts, judgeFailure, type JudgeFailureView } from "../judge-attempts";
  import { hostAnswers } from "../judge-host";
  import { choiceNames, judgeVotes } from "../judge-votes";
  import type { WorkflowStepView } from "../types";
  import JudgeVotes from "./judge-votes.svelte";

  let { step, config = null }: {
    step: Pick<WorkflowStepView, "output" | "code" | "message">;
    /** The judge's settings where they are at hand: its choices are then called what their author called them. */
    config?: Readonly<Record<string, unknown>> | null;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const failure = $derived(judgeFailure(step.output?.failure, step.code, step.message, copy.judge, hostAnswers(step.output, i18n.t)));
  const nameOf = $derived(choiceNames(config, i18n.locale));
  const votes = $derived(judgeVotes(step.output, copy.judge, nameOf));
  const earlier = $derived(earlierAttempts(step.output, copy.judge, copy.codes, copy.noReason, i18n.locale, nameOf, (output) => hostAnswers(output, i18n.t)));
</script>

{#snippet why(view: JudgeFailureView)}
  {#if view.lead}<p class="break-words" data-testid="workflow-judge-lead">{view.lead}</p>{/if}
  {#if view.said}
    <div class="grid min-w-0 gap-0.5" data-testid="workflow-judge-said">
      <p class="text-muted-foreground">{copy.judge.said}</p>
      <p class="min-w-0 whitespace-pre-wrap wrap-anywhere select-text" dir="auto">{view.said}</p>
    </div>
  {/if}
  {#if view.facts.length > 0}
    <dl class="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5" data-testid="workflow-judge-facts">
      {#each view.facts as fact (fact.key)}
        <div class="flex min-w-0 gap-1" data-key={fact.key}>
          <dt class="text-muted-foreground">{fact.label}</dt>
          <dd class={["min-w-0 wrap-anywhere select-text", fact.word && "font-mono"]}>{fact.value}</dd>
        </div>
      {/each}
    </dl>
  {/if}
  {#if view.answer}
    <div class="border-border grid min-w-0 gap-0.5 border-s-2 ps-2" data-testid="workflow-judge-unused">
      <p><span class="text-muted-foreground">{copy.judge.unused}</span> <bdi class={["wrap-anywhere", !view.answer.named && "font-mono"]}>{view.answer.choice}</bdi></p>
      {#if view.answer.reason}<p class="min-w-0 whitespace-pre-wrap wrap-anywhere select-text" dir="auto">{view.answer.reason}</p>{/if}
      <p class="text-muted-foreground break-words">{copy.judge.unusedState}</p>
    </div>
  {/if}
{/snippet}

{#if votes}<JudgeVotes view={votes} />{/if}
{#if failure}
  <div class="grid min-w-0 gap-1 text-xs" data-testid="workflow-judge-failure">
    <p class="text-muted-foreground font-medium uppercase">{copy.judge.title}</p>
    {@render why(failure)}
  </div>
{/if}
{#if earlier.length > 0}
  <div class="grid min-w-0 gap-1 text-xs" data-testid="workflow-judge-earlier">
    <p class="text-muted-foreground font-medium uppercase">{fmt(copy.judge.earlier, { count: earlier.length })}</p>
    <ol class="grid min-w-0 gap-2">
      {#each earlier as attempt, index (index)}
        <li class="grid min-w-0 gap-1" data-testid="workflow-judge-attempt">
          <p class="text-muted-foreground flex min-w-0 flex-wrap gap-x-2 tabular-nums" data-testid="workflow-judge-attempt-head">
            <span>#{index + 1}</span>
            {#if attempt.ai}<bdi class="text-foreground wrap-anywhere" data-testid="workflow-judge-attempt-ai">{attempt.ai}</bdi>{/if}
            {#if attempt.at}<span>{formatFlowDateTime(attempt.at, i18n.locale)}</span>{/if}
            {#if attempt.cost}<span data-testid="workflow-judge-attempt-cost">{fmt(copy.judgeCost, { cost: attempt.cost })}</span>{/if}
          </p>
          <p class="break-words">{attempt.words}</p>
          {#if attempt.failure}{@render why(attempt.failure)}{/if}
          {#if attempt.votes}<JudgeVotes view={attempt.votes} />{/if}
        </li>
      {/each}
    </ol>
  </div>
{/if}
