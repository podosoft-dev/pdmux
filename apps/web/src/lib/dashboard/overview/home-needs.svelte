<script lang="ts">
  /**
   * What is blocked on a person (`needsYou`): approvals with their answers inline and sessions
   * waiting for input, each with the one action that answers it. The same items on the PC home
   * (cards, two to a row) and the phone home (rows).
   *
   * An approval's words and options come from `approvalShown`, the approval card's own function,
   * so an answer reads the same here as on the run's screen. Two answers are shown, the rest are
   * behind "more answers"; the first is the filled one. No preview of the question is invented: a
   * session shows only what its agent reported (program and how long).
   */
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { activityElapsed } from "@pdmux/ui";
  import type { TerminalSlot } from "@pdmux/core";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { answerApproval } from "#lib/workflows/answer-approval.js";
  import { approvalShown } from "#lib/workflows/run-model.js";
  import ApprovalFacts from "#lib/workflows/components/approval-facts.svelte";
  import { uiTranslate } from "../ui-i18n";
  import { agoWords } from "../disconnected";
  import type { NeedsYouItem } from "./overview-model";

  let {
    items,
    variant,
    now,
    onOpenSession,
    onAnswered,
  }: {
    items: NeedsYouItem[];
    /** `cards` on the PC home, `rows` on a phone. */
    variant: "cards" | "rows";
    now: number;
    onOpenSession: (slot: TerminalSlot) => void;
    onAnswered: (stepId: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.home);
  const t = $derived(uiTranslate(i18n.t));
  const SHOWN = 2;
  const ago = (at: string): string =>
    agoWords(at, now, { ago: copy.approvalAge, justNow: i18n.t.overview.terminals.justNow, days: i18n.t.shellNav.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  let busy = $state<string | null>(null);

  async function answer(stepId: string, option: { id: string; label: string }): Promise<void> {
    if (busy) return;
    busy = stepId;
    try {
      if (await answerApproval(stepId, option, i18n.t.workflows, i18n.locale)) onAnswered(stepId);
    } finally {
      busy = null;
    }
  }

  const cards = $derived(variant === "cards");
  const ITEM = $derived(
    cards
      ? "bg-card border-line-soft grid min-w-0 content-start gap-2 rounded-lg border border-s-[3px] border-s-status-warning p-3"
      : "grid min-w-0 gap-2 px-4 py-3",
  );
  const ACTION = "h-8 pointer-coarse:h-11";
</script>

<ul class={cards ? "grid gap-3 lg:grid-cols-2" : "divide-line-soft divide-y"} data-testid="home-needs-list">
  {#each items as item (item.key)}
    <li class={ITEM} data-pdmux-home-item={item.kind} data-pdmux-phase="needs">
      {#if item.kind === "approval"}
        {@const shown = approvalShown(item.approval, i18n.locale, i18n.t.workflows.approval)}
        {@const rest = shown.options.slice(SHOWN)}
        <div class="flex min-w-0 items-start gap-2">
          <WorkflowIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium" data-pdmux-home-title>{shown.title}</p>
            <p class="text-muted-foreground truncate text-xs">
              {[item.approval.workflowName, ago(item.approval.createdAt)].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>
        {#if shown.message}
          <!-- The author's own words, which the feed carries: not a preview of anything else. -->
          <p class="text-ui line-clamp-2 break-words whitespace-pre-line">{shown.message}</p>
        {/if}
        <ApprovalFacts facts={item.approval.facts} compact />
        <div class="flex flex-wrap items-center gap-2" role="group" aria-label={i18n.t.workflows.approval.options}>
          {#each shown.options.slice(0, SHOWN) as option, index (option.id)}
            <Button
              size="sm"
              variant={index === 0 ? "default" : "outline"}
              class={ACTION}
              disabled={busy !== null}
              onclick={() => answer(item.approval.stepId, option)}
              data-testid="home-approval-option"
              data-option={option.id}
            >{option.label}</Button>
          {/each}
          {#if rest.length}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                {#snippet child({ props })}
                  <Button {...props} size="icon" variant="outline" class="size-8 pointer-coarse:size-11" aria-label={copy.more} disabled={busy !== null} data-testid="home-approval-more">
                    <EllipsisIcon class="size-4" aria-hidden="true" />
                  </Button>
                {/snippet}
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="start">
                {#each rest as option (option.id)}
                  <DropdownMenu.Item onSelect={() => answer(item.approval.stepId, option)} data-testid="home-approval-option" data-option={option.id}>{option.label}</DropdownMenu.Item>
                {/each}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          {/if}
          <Button size="sm" variant="ghost" class={ACTION} href={`/workflows/runs/${encodeURIComponent(item.approval.runId)}`} data-testid="home-approval-run">{copy.viewRun}</Button>
        </div>
      {:else}
        {@const Icon = item.session.activity?.ai ? SparklesIcon : SquareTerminalIcon}
        {@const age = item.session.activity ? activityElapsed(item.session.activity, t) : ""}
        <div class="flex min-w-0 items-start gap-2">
          <Icon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm"><span class="font-medium" data-pdmux-home-title>{item.session.name}</span> <span class="text-muted-foreground">{item.session.hostName}</span></p>
            <p class="text-status-warning flex items-center gap-1 truncate text-xs" data-pdmux-phase-word>
              <CircleHelpIcon class="size-3.5 shrink-0" aria-hidden="true" />{i18n.t.pdmux.pane.phase.needs}{[item.session.activity?.program, age].filter(Boolean).map((part) => ` · ${part}`).join("")}
            </p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <Button size="sm" variant="outline" class={ACTION} onclick={() => onOpenSession(item.session.slot)} data-testid="home-session-open">{copy.openInTerminal}</Button>
          <!-- A session a run holds waits on a question the run handed to a person: the run is the other way in. -->
          {#if item.session.run}<Button size="sm" variant="ghost" class={ACTION} href={`/workflows/runs/${encodeURIComponent(item.session.run.runId)}`} data-testid="home-session-run">{copy.viewRun}</Button>{/if}
        </div>
      {/if}
    </li>
  {/each}
</ul>
