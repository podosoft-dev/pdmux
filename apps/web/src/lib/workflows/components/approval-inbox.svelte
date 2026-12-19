<script lang="ts">
  /**
   * The header's approval inbox: a count, and the questions waiting on this person.
   *
   * Rendered only where the shell provides `WorkflowApprovals` — with `workflowsEnabled`
   * off, or in the desktop shell (its local API has no workflow module), there is nothing
   * to ask and the button is not drawn at all.
   *
   * ⚠ THE PANEL STOPS ABOVE THE PHONE'S TAB BAR. It hangs from the trigger at the top of
   * the column and is capped at 70dvh, which leaves the bottom 49px bar uncovered on any
   * phone taller than ~330px — an open inbox never hides the four tabs a phone navigates by
   * (measured in TC-PDFLOW-016).
   *
   * The panel ends in a way into the workflow list: the inbox is the one workflow control a
   * person sees on every screen, so it is where "where do I find these?" gets its answer.
   *
   * A CLI that asks something waits for the person too, and is no approval. The panel says how many
   * sessions do and lists them as home does (`needsYou`, `HomeNeeds`), so "no approvals" never stands
   * alone over a question. The badge and the button's name count approvals only: home's badge has both.
   */
  import { MediaQuery } from "svelte/reactivity";
  import InboxIcon from "@lucide/svelte/icons/inbox";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { SHELL_STACKED_QUERY, type TerminalSlot } from "@pdmux/core";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { useWorkflowApprovals } from "../approvals.svelte";
  import ApprovalCard from "./approval-card.svelte";
  import AttentionCount from "#lib/dashboard/components/attention-count.svelte";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import HomeNeeds from "#lib/dashboard/overview/home-needs.svelte";
  import { needsYou, overviewSessions } from "#lib/dashboard/overview/overview-model.js";
  import { revealSession } from "#lib/dashboard/reveal-session.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";

  /** `start` where the trigger sits at the left of the screen (the sidebar's brand row). */
  let { align = "end" }: { align?: "start" | "end" } = $props();
  const approvals = useWorkflowApprovals();
  const shell = useShellState();
  const hostRows = useHostRows();
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.approval);
  let open = $state(false);
  const count = $derived(approvals?.items.length ?? 0);
  const label = $derived(count > 0 ? fmt(copy.inboxCount, { count }) : copy.inbox);
  /** The sessions among home's "needs you"; the approvals are the cards above them. */
  const asking = $derived(needsYou([], overviewSessions(hostRows(), "", shell.feed.now)));

  function openSession(slot: TerminalSlot): void {
    open = false;
    void revealSession(shell, slot, stacked.current);
  }
</script>

{#if approvals}
  <Popover.Root bind:open>
    <Popover.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="ghost" size="icon" class="relative pointer-coarse:size-11" title={label} aria-label={label} data-testid="workflow-inbox" data-count={count}>
          <InboxIcon class="size-4" aria-hidden="true" />
          {#if count > 0}
            <AttentionCount {count} class="absolute -top-1 -right-1" aria-hidden="true" data-testid="workflow-inbox-count" />
          {/if}
        </Button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content
      {align}
      collisionPadding={8}
      class="grid max-h-[min(70dvh,var(--bits-popover-content-available-height))] w-96 max-w-[calc(100vw-1rem)] gap-2 overflow-y-auto p-2"
      data-testid="workflow-inbox-panel"
    >
      <p class="px-2 text-sm font-medium">{copy.inbox}</p>
      {#if approvals.state === "failed"}
        <p class="text-status-danger px-2 text-xs" data-testid="workflow-inbox-failed">{copy.failed}</p>
      {/if}
      {#if count === 0 && asking.length === 0 && approvals.state === "ok"}
        <div class="text-muted-foreground flex flex-col items-center gap-2 px-1 py-3 text-center text-sm" data-testid="workflow-inbox-empty">
          <InboxIcon class="size-6" aria-hidden="true" />
          <p>{copy.none}</p>
        </div>
      {/if}
      {#each approvals.items as approval (approval.stepId)}
        <ApprovalCard {approval} showWorkflow runLink compact onAnswered={(stepId) => approvals.answered(stepId)} />
      {/each}
      {#if asking.length > 0}
        <section class="-mx-2 grid min-w-0 gap-1" data-testid="workflow-inbox-sessions" data-count={asking.length}>
          <p class="px-4 text-ui">{asking.length === 1 ? copy.sessionsWaitingOne : fmt(copy.sessionsWaiting, { count: asking.length })}</p>
          <HomeNeeds items={asking} variant="rows" now={shell.feed.now} onOpenSession={openSession} onAnswered={(stepId) => approvals.answered(stepId)} />
        </section>
      {/if}
      <Button href="/workflows" variant="ghost" size="sm" class="justify-start" onclick={() => (open = false)} data-testid="workflow-inbox-open-list">
        <PopupIcon icon={WorkflowIcon} />{copy.openList}
      </Button>
    </Popover.Content>
  </Popover.Root>
{/if}
