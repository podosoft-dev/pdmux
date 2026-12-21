<script lang="ts">
  /**
   * What Claude answered in an `agent.run` step, and how it ended.
   *
   * ⚠ A MODEL WROTE THE ANSWER, after reading what may be a web page or an issue: it is drawn as text, never as markup or a link.
   */
  import { getI18n } from "#lib/i18n/index.js";
  import { agentRunResult } from "../agent-run-view";
  import { shownWhole } from "../run-model";
  import type { WorkflowStepView } from "../types";
  import OutputTail from "./output-tail.svelte";

  let { step }: { step: Pick<WorkflowStepView, "nodeType" | "status" | "output" | "code"> } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.runView);
  const result = $derived(agentRunResult(step, copy, i18n.locale));
</script>

{#if result}
  <section class="grid min-w-0 gap-2" data-testid="workflow-agent-run-result">
    {#if result.answer}
      <div class="grid min-w-0 gap-1">
        <p class="text-muted-foreground font-medium">{words.agentRun.answer}</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div tabindex="0" role="region" aria-label={words.agentRun.answer} class="border-line-soft bg-background focus-visible:ring-ring/50 max-h-[min(24rem,50dvh)] min-w-0 overflow-auto rounded-sm border p-3 outline-none focus-visible:ring-3">
          <p dir="auto" class="text-ui min-w-0 whitespace-pre-wrap select-text wrap-anywhere" data-testid="workflow-agent-run-answer">{result.answer}</p>
        </div>
        {#if result.answerCut}<p class="text-muted-foreground" data-testid="workflow-agent-run-cut">{words.agentRun.answerCut}</p>{/if}
      </div>
    {/if}
    {#if result.facts.length > 0}
      <dl class="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 tabular-nums" data-testid="workflow-agent-run-facts">
        {#each result.facts as fact (fact.key)}
          <div class="flex min-w-0 gap-1.5" data-key={fact.key}><dt class="text-muted-foreground shrink-0">{fact.label}</dt><dd class="min-w-0 wrap-anywhere">{fact.value}</dd></div>
        {/each}
      </dl>
    {/if}
    {#each [["cwd", copy.fields.cwd, result.cwd], ["conversation", words.agentRun.conversation, result.conversationId], ["transcript", words.cost.transcript, result.transcriptPath]] as const as [key, label, value] (key)}
      {#if value}
        <div class="grid min-w-0 gap-0.5">
          <p class="text-muted-foreground">{label}</p>
          <p dir="ltr" class="min-w-0 font-mono text-2xs break-all select-text" data-testid={`workflow-agent-run-${key}`}>{shownWhole(value)}</p>
        </div>
      {/if}
    {/each}
    {#if result.stderr}
      <div class="grid min-w-0 gap-1" data-testid="workflow-agent-run-stderr">
        <p class="text-muted-foreground"><span class="font-medium">{words.rows.stderr}</span> <span class="font-mono text-2xs">stderr</span></p>
        <OutputTail text={result.stderr} label={words.rows.stderr} />
      </div>
    {/if}
  </section>
{/if}
