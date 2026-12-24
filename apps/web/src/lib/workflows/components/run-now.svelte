<script lang="ts">
  /**
   * The step the run is on, above its timeline: its name, how long it has taken and what it waits for, or what went wrong
   * where it needs a person. Only what goes on now: a press on a row or on the graph never changes it, and an approval
   * or a question has its own card instead.
   */
  import type { Snippet } from "svelte";
  import type { WorkflowNode } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { agentRunDoing } from "../agent-run-view";
  import { inLineShort } from "../job-view";
  import { backgroundWaitText } from "../background-wait";
  import { failureWords } from "../error-words";
  import { confirmedSince } from "../job-view";
  import { nodeTitle, typeLabel } from "../node-form";
  import { pickWaitText } from "../pick-view";
  import { formatElapsed, sentenceText, startWaitingText, stepElapsedMs, stepShownStatus, stepWaitingFor, tellsEarlierAttempt, waitsByItself } from "../run-model";
  import { rowStart } from "../run-rows";
  import { pendingAway, pendingParts, waitsToLookAgain } from "../step-pending";
  import { formatFlowClock, formatFlowDateTime } from "../time";
  import type { WorkflowStepView } from "../types";
  import StepStatus from "./step-status.svelte";

  let { step, node, now, host = null, actions }: {
    step: WorkflowStepView;
    node: WorkflowNode | null;
    now: number;
    /** The host's name, where the page knows it. */
    host?: string | null;
    actions?: Snippet;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const title = $derived(node ? nodeTitle(node, copy) : typeLabel(step.nodeType, copy));
  const attention = $derived(step.status === "needs-attention");
  const elapsed = $derived(stepElapsedMs(step, now));
  /** A stop nobody could confirm, confirmed since: no longer "it is not known whether it stopped". */
  const gone = $derived(confirmedSince(step, host, copy, i18n.locale));
  /** Why it stands still, in the reader's words: a start that left a question to a person, else its code or message. */
  const said = $derived.by(() => {
    if (gone) return gone;
    const waiting = startWaitingText(step.output, copy.runView, true, step.code);
    if (waiting) return sentenceText(waiting);
    // Its host is away while it waits to look again: what the step does about it, not an error.
    const away = pendingAway(step, copy);
    if (away) return away;
    return !tellsEarlierAttempt(step) && (step.message || step.code) ? failureWords(step, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes).text : null;
  });
  const waitsFor = $derived.by(() => {
    // Between two looks the step waits for the next one, which its facts say with the time.
    if (waitsToLookAgain(step)) return null;
    // A Claude that has ended is not waited for, nor a job no host has: the step's row says what comes when the run goes on.
    const doing = agentRunDoing(step);
    const reason = doing === "ended" || doing === "unsent" ? null : stepWaitingFor(step);
    return backgroundWaitText(step, node, copy) ?? inLineShort(step, node?.config, copy) ?? (reason === null ? null : (reason === "pick" ? pickWaitText(step, copy) : null) ?? ((copy.runView.waitingFor as Record<string, string>)[reason] ?? null));
  });
  const facts = $derived([
    ...(step.startedAt ? [fmt(copy.runView.rows.startedAt, { time: formatFlowClock(rowStart(step), i18n.locale) })] : []),
    ...(host ? [host] : []),
    ...(waitsFor ? [waitsFor] : []),
    ...pendingParts(step, now, copy, i18n.locale),
  ]);
</script>

<section
  class={["bg-card grid min-w-0 gap-2 rounded-lg border p-3", attention && "border-s-status-warning border-s-[3px]"]}
  aria-label={attention ? copy.runView.rows.attention : copy.runView.rows.now}
  data-testid="workflow-run-now"
  data-node-id={step.nodeId}
  data-status={step.status}
>
  <div class="flex min-w-0 flex-wrap items-center gap-2">
    <h2 class="min-w-0 truncate text-sm font-medium" {title}>{title}</h2>
    <StepStatus status={stepShownStatus(step.status, step.nodeType, step.branch, step)} byItself={waitsByItself(step)} />
    {#if elapsed !== null}<span class="text-muted-foreground text-xs tabular-nums" data-testid="workflow-run-now-elapsed">{formatElapsed(elapsed, copy.elapsed)}</span>{/if}
  </div>
  {#if said}<p class={["text-ui wrap-anywhere", attention && !gone && "text-status-danger"]} data-testid="workflow-run-now-said">{said}</p>{/if}
  {#if !attention && facts.length > 0}
    <!-- The dot stays with the word before it: a line never begins with one. -->
    <p class="text-muted-foreground text-xs break-words tabular-nums" title={step.startedAt ? formatFlowDateTime(rowStart(step), i18n.locale) : undefined} data-testid="workflow-run-now-facts">{facts.join("\u00a0· ")}</p>
  {/if}
  {@render actions?.()}
</section>
