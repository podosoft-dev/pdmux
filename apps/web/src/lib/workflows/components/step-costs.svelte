<script lang="ts">
  /** What a step's AI is said to have cost: the estimate of its answers, or what a command said of itself and where it keeps the conversation. */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { estimateOf, reportedOf, reportProblemText, signInText } from "../run-costs";
  import { shownWhole } from "../run-model";
  import type { WorkflowStepView } from "../types";
  import CostLine from "./cost-line.svelte";

  let { step }: { step: Pick<WorkflowStepView, "nodeType" | "attempt" | "status" | "output"> } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const estimate = $derived(estimateOf(step));
  const reported = $derived(reportedOf(step));
</script>

{#if estimate}
  <CostLine usd={estimate.usd} template={copy.judgeCost} hint={signInText(estimate.signIn, copy)} testid="workflow-step-estimate" />
{/if}
{#if reported}
  <section class="grid min-w-0 gap-1" data-testid="workflow-step-reported">
    {#if reported.usd !== null}
      <CostLine usd={reported.usd} template={copy.cost.command} note={reported.attempts > 1 ? fmt(copy.cost.ofAttempts, { count: reported.attempts }) : null} testid="workflow-step-reported-cost" />
    {/if}
    {#if reported.transcriptPath}
      <p class="text-muted-foreground">{copy.cost.transcript}</p>
      <!-- Left to right and isolated: a path's own letters never reorder what is around it. -->
      <p dir="ltr" class="min-w-0 font-mono text-2xs break-all select-text" data-testid="workflow-step-transcript">{shownWhole(reported.transcriptPath)}</p>
    {/if}
    {#if reported.problem}<p class="text-muted-foreground break-words" data-testid="workflow-step-report-problem" data-code={reported.problem.code}>{reportProblemText(reported.problem, copy)}</p>{/if}
  </section>
{/if}
