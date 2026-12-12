<script lang="ts">
  /**
   * One question a run is waiting on, with its answers as buttons.
   *
   * The same card in three places — inline on the run's screen, on a status card and in
   * the header's inbox — so an approval reads and answers the same way wherever it is met.
   * Answering is the decision itself and is not confirmed again: the options are the
   * workflow author's words, and a wrong click on a branch is what the branch's own steps
   * (or a cancel) are for.
   */
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { workflowsApi } from "../api";
  import { approvalShown, type PendingApproval } from "../run-model";
  import { answeredBy, workflowError } from "../wording";

  let {
    approval,
    showWorkflow = false,
    runLink = false,
    compact = false,
    onAnswered,
  }: {
    approval: PendingApproval;
    /** Name the workflow: the card is shown away from its run. */
    showWorkflow?: boolean;
    runLink?: boolean;
    compact?: boolean;
    onAnswered?: (stepId: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  // The author's words in the reader's language when they wrote them, pdmux's on a start approval.
  const shown = $derived(approvalShown(approval, i18n.locale, copy.approval));
  let busy = $state<string | null>(null);

  async function answer(option: { id: string; label: string }): Promise<void> {
    if (busy) return;
    busy = option.id;
    try {
      await workflowsApi.decide(approval.stepId, option.id);
      toast.success(fmt(copy.approval.answered, { option: option.label }));
      onAnswered?.(approval.stepId);
    } catch (cause) {
      toast.error(workflowError(cause, copy, i18n.locale));
      // Somebody else answered first: the card has nothing left to ask.
      if (answeredBy(cause)) onAnswered?.(approval.stepId);
    } finally {
      busy = null;
    }
  }
</script>

<div class={["bg-card grid gap-2 rounded-md border", compact ? "p-2.5" : "p-3"]} data-testid="workflow-approval" data-step-id={approval.stepId} data-run-id={approval.runId}>
  <div class="grid min-w-0 gap-0.5">
    {#if showWorkflow && approval.workflowName}
      <p class="text-muted-foreground truncate text-xs" data-testid="workflow-approval-workflow">{approval.workflowName}</p>
    {/if}
    <p class="text-sm font-medium break-words" data-testid="workflow-approval-title">
      {approval.kind === "start" ? `${copy.approval.start} · ` : ""}{shown.title}
    </p>
    {#if shown.message}
      <p class={["text-muted-foreground text-[0.8125rem] break-words whitespace-pre-line", compact && "line-clamp-3"]} data-testid="workflow-approval-message">{shown.message}</p>
    {/if}
    {#if approval.deadlineAt}
      <p class="text-muted-foreground text-xs">{fmt(copy.approval.expires, { time: formatFlowDateTime(approval.deadlineAt, i18n.locale) })}</p>
    {/if}
  </div>
  <div class="flex flex-wrap items-center gap-2" role="group" aria-label={copy.approval.options}>
    {#each shown.options as option, index (option.id)}
      <Button
        size="sm"
        variant={index === 0 ? "default" : "outline"}
        class="pointer-coarse:h-11"
        disabled={busy !== null}
        onclick={() => answer(option)}
        data-testid="workflow-approval-option"
        data-option={option.id}
      >{option.label}</Button>
    {/each}
    {#if runLink}
      <Button size="sm" variant="ghost" class="ms-auto pointer-coarse:h-11" href={`/workflows/runs/${approval.runId}`} data-testid="workflow-approval-open">{copy.approval.openRun}</Button>
    {/if}
  </div>
</div>
