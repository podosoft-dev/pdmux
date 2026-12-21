<script lang="ts">
  /** What a step's AI is said to have cost: the estimate of its answers, or what a command said of itself and where it keeps the conversation. */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { claudeCostProblem, conversationCostOf, estimateOf, reportedOf, reportProblemText, signInText } from "../run-costs";
  import { shownWhole } from "../run-model";
  import type { WorkflowStepView } from "../types";
  import CostLine from "./cost-line.svelte";

  let { step }: { step: Pick<WorkflowStepView, "nodeType" | "attempt" | "status" | "output"> } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const estimate = $derived(estimateOf(step));
  const conversation = $derived(conversationCostOf(step));
  const reported = $derived(reportedOf(step));
  const unknown = $derived(claudeCostProblem(step, copy));
  /** Where the conversation is, to go on from it: its number, and the file it is kept in. */
  const places = $derived([["conversation", copy.agentRun.conversation, reported?.conversationId], ["transcript", copy.cost.transcript, reported?.transcriptPath]] as const);
</script>

{#snippet whole()}{#if conversation !== null}<CostLine usd={conversation} template={step.nodeType === "agent.run" ? copy.cost.conversation : copy.cost.commandConversation} testid="workflow-step-conversation-cost" />{/if}{/snippet}

{#if estimate}
  <CostLine usd={estimate.usd} template={copy.judgeCost} hint={signInText(estimate.signIn, copy)} testid="workflow-step-estimate" />
{/if}
{#if step.nodeType === "agent.run"}{@render whole()}{/if}
{#if unknown}<p class="text-muted-foreground break-words" data-testid="workflow-step-report-problem" data-code={unknown.code}>{unknown.text}</p>{/if}
{#if reported}
  <section class="grid min-w-0 gap-1" data-testid="workflow-step-reported">
    {#if reported.usd !== null}
      <CostLine usd={reported.usd} template={copy.cost.command} note={reported.attempts > 1 ? fmt(copy.cost.ofAttempts, { count: reported.attempts }) : null} testid="workflow-step-reported-cost" />
    {/if}
    {@render whole()}
    {#each places as [key, label, value] (key)}
      {#if value}
        <p class="text-muted-foreground">{label}</p>
        <!-- Left to right and isolated: a path's own letters never reorder what is around it. -->
        <p dir="ltr" class="min-w-0 font-mono text-2xs break-all select-text" data-testid={`workflow-step-${key}`}>{shownWhole(value)}</p>
      {/if}
    {/each}
    {#if reported.problem}<p class="text-muted-foreground break-words" data-testid="workflow-step-report-problem" data-code={reported.problem.code}>{reportProblemText(reported.problem, copy)}</p>{/if}
  </section>
{/if}
