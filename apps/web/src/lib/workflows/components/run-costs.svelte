<script lang="ts">
  /**
   * What the AI behind a run is said to have cost: the estimate of its judges and answers, that of its steps that run Claude, and
   * what its commands said of themselves. Side by side where there is room, never added up; a figure nothing reported is not drawn.
   */
  import { getI18n } from "#lib/i18n/index.js";
  import { signInOf, signInText } from "../run-costs";
  import type { WorkflowRunDetail } from "../types";
  import CostLine from "./cost-line.svelte";

  let { run }: { run: Pick<WorkflowRunDetail, "judgeCostUsd" | "judgeApiKey" | "commandCostUsd" | "agentRunCostUsd"> } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const estimate = $derived(run.judgeCostUsd ?? null);
  const reported = $derived(run.commandCostUsd ?? null);
  /** ⚠ ZERO SAYS NOTHING: only a cost that is one is drawn. */
  const claude = $derived(run.agentRunCostUsd ? run.agentRunCostUsd : null);
</script>

{#if estimate !== null || reported !== null || claude !== null}
  <div class="grid min-w-0 shrink-0 gap-x-8 gap-y-2 min-[600px]:grid-cols-[max-content_minmax(0,1fr)]" data-testid="workflow-run-costs">
    {#if estimate !== null}<CostLine usd={estimate} template={claude === null ? copy.judgeCost : copy.cost.decisions} hint={signInText(signInOf(run.judgeApiKey), copy)} quiet testid="workflow-run-judge-cost" />{/if}
    {#if claude !== null}<CostLine usd={claude} template={copy.cost.agentRun} hint={copy.cost.agentRunHint} quiet testid="workflow-run-agent-run-cost" />{/if}
    {#if reported !== null}<CostLine usd={reported} template={copy.cost.command} hint={copy.cost.commandHint} quiet testid="workflow-run-command-cost" />{/if}
  </div>
{/if}
