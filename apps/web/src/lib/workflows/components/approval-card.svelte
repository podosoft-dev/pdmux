<script lang="ts">
  /**
   * One question a run is waiting on, with its answers as buttons.
   *
   * The same card in three places — inline on the run's screen, on a status card and in
   * the header's inbox — so an approval reads and answers the same way wherever it is met.
   * Answering is the decision itself and is not confirmed again: the options are the
   * workflow author's words, and a wrong click on a branch is what the branch's own steps
   * (or a cancel) are for.
   *
   * An answer that grants a permission to a session says so in words under the answers, and its
   * button points at that sentence: what choosing it attaches, and to which session. This card is
   * only ever on the app's pages, the one place such an answer is chosen.
   */
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { workflowsApi } from "../api";
  import { approvalAnswerersText, approvalShown, approvalWaitNotes, optionGrantText, type PendingApproval } from "../run-model";
  import { answeredBy, workflowError } from "../wording";
  import ApprovalFacts from "./approval-facts.svelte";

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
  // A reader the answer would refuse is told who may, instead of buttons that fail (the server says which).
  const othersAnswer = $derived(approvalAnswerersText(approval, i18n.locale, copy.approval));
  const granting = $derived(othersAnswer !== null ? [] : shown.options.flatMap((option) => (option.grants ? [{ ...option, grants: option.grants }] : [])));
  // Until when it waits, and the reminders sent: quiet, under the question, in the site's time zone.
  const notes = $derived(approvalWaitNotes(approval, copy.approval, (time) => formatFlowDateTime(time, i18n.locale)));
  const grantId = (optionId: string): string => `workflow-approval-${approval.stepId}-grants-${optionId}`;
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
      <p class={["text-muted-foreground text-ui break-words whitespace-pre-line", compact && "line-clamp-3"]} data-testid="workflow-approval-message">{shown.message}</p>
    {/if}
    {#if approval.facts && approval.facts.length > 0}
      <div class="py-1"><ApprovalFacts facts={approval.facts} {compact} /></div>
    {/if}
    {#each notes as note, index (index)}
      <p class="text-muted-foreground text-xs" data-testid="workflow-approval-time">{note}</p>
    {/each}
  </div>
  <div class="flex flex-wrap items-center gap-2" role="group" aria-label={copy.approval.options}>
    {#if othersAnswer !== null}
      <p class="text-muted-foreground text-ui min-w-0 break-words" data-testid="workflow-approval-others">{othersAnswer}</p>
    {:else}
      {#each shown.options as option, index (option.id)}
        <Button
          size="sm"
          variant={index === 0 ? "default" : "outline"}
          class="pointer-coarse:h-11"
          disabled={busy !== null}
          onclick={() => answer(option)}
          aria-describedby={option.grants ? grantId(option.id) : undefined}
          data-testid="workflow-approval-option"
          data-option={option.id}
          data-grants={option.grants ? option.grants.join(",") : undefined}
        >{#if option.grants}<KeyRoundIcon class="size-4" aria-hidden="true" />{/if}{option.label}</Button>
      {/each}
    {/if}
    {#if runLink}
      <Button size="sm" variant="ghost" class="ms-auto pointer-coarse:h-11" href={`/workflows/runs/${approval.runId}`} data-testid="workflow-approval-open">{copy.approval.openRun}</Button>
    {/if}
  </div>
  {#if granting.length > 0}
    <ul class="grid gap-1">
      {#each granting as option (option.id)}
        <li id={grantId(option.id)} class="text-muted-foreground flex items-start gap-1.5 text-xs break-words" data-testid="workflow-approval-grants" data-option={option.id}>
          <KeyRoundIcon class="mt-px size-3.5 shrink-0" aria-hidden="true" />
          <span class="min-w-0">{optionGrantText(option, approval.grantsTo, copy.approval)}</span>
        </li>
      {/each}
    </ul>
  {/if}
</div>
