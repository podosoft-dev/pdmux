<script lang="ts">
  /**
   * The run's steps in the order they happened, newest at the bottom, bounded to
   * `TIMELINE_LIMIT` with the rest counted rather than dropped silently.
   *
   * A log, not a table: one line per event, read top to bottom. A step's line is a button that
   * opens that step's detail under it, the two drawn as one band; the line stays in sight at the
   * top while its detail is scrolled. One is open at a time, and the page says which: by the
   * step's id, a step of a repeat group having a line for each pass. `DataTable` is for lists a person sorts and pages; sorting a
   * timeline or paging through it would break the one order that gives it meaning.
   *
   * A person's change to the run is a line of its own, marked as theirs, between the
   * steps it came between: who, when, and which step — never what they typed.
   *
   * A task is one step however many prompts it sends: what it did inside (sent, the turn
   * ended, read its result, reminded) is listed under its line, smaller, not as steps.
   */
  import type { Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { WorkflowDefinition } from "@pdmux/core";
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import FlagIcon from "@lucide/svelte/icons/flag";
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import PowerIcon from "@lucide/svelte/icons/power";
  import TimerOffIcon from "@lucide/svelte/icons/timer-off";
  import UserPenIcon from "@lucide/svelte/icons/user-pen";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { edgeConditionLabel, nodeTitle, typeLabel } from "../node-form";
  import { changeText, timelineEvents } from "../run-changes";
  import { blockRows } from "../run-blocks";
  import { approvalTimeText, claimLines, formatElapsed, grantedOf, grantedText, sentenceText, startWaitingText, stepElapsedMs, stepShownStatus, tellsEarlierAttempt, TIMELINE_LIMIT, waitsByItself } from "../run-model";
  import { attemptsMade, rowStart } from "../run-rows";
  import { failureWords, stepSaid } from "../error-words";
  import { confirmedSince, inLineShort } from "../job-view";
  import { goesOnAfterLost } from "../exec-lost";
  import { decisionByText, decisionHeldText, decisionReasonText, stepActionText, taskActions, taskDecisions, type DecisionView } from "../task-view";
  import { decisionAct, shortReason } from "../run-end";
  import { heldBackWords, wouldSendOf } from "../dry-run-view";
  import { pendingShort } from "../step-pending";
  import { issueResult } from "../queue-text";
  import { stopLines } from "../stop-view";
  import { formatFlowClock, formatFlowDateTime } from "../time";
  import type { WorkflowRunChange, WorkflowStepView } from "../types";
  import StepStatus from "./step-status.svelte";

  /** Overlaps a timeline entry names; the step's own detail names every one the step kept. */
  const TIMELINE_OVERLAPS = 2;

  let {
    steps,
    changes = [],
    definition,
    original = null,
    open = null,
    onToggle,
    detail,
    limit = TIMELINE_LIMIT,
    selected,
    now,
    runEnd = null,
    onSelect,
    said = [],
    byHand = null,
  }: {
    steps: readonly WorkflowStepView[];
    changes?: readonly WorkflowRunChange[];
    definition: WorkflowDefinition | null;
    /** The version the run started from: names a step a person has since taken out. */
    original?: WorkflowDefinition | null;
    /** The step whose line is open. */
    open?: string | null;
    /** A press on a step's line, with the line itself so the page can keep it where it is. */
    onToggle?: (stepId: string, line: HTMLElement) => void;
    /** What an open line shows under itself. */
    detail?: Snippet<[WorkflowStepView]>;
    /** How many of the newest lines are drawn. */
    limit?: number;
    /** The node a person picked that has no line: a change that made it is marked. */
    selected: string | null; now: number;
    /** When the run ended; null while it goes on. */
    runEnd?: string | null;
    /** A press on a change's line, with the node it is about. */
    onSelect: (nodeId: string) => void;
    /** Sentences the page already says whole above the timeline: a row that would repeat one says its reason short. */
    said?: readonly string[];
    /** In a run of one node, its own id: a step that says it was carried from there holds a value a person gave. */
    byHand?: string | null;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  /** What a step's row says beside its name: why a start left the folder-trust question to a person, in the reader's words. */
  /** A start's wait is said without its folder here: the step's panel draws the folder apart. */
  const saidOf = (step: WorkflowStepView): string | null => {
    const pending = pendingShort(step, now, copy, i18n.locale);
    if (pending !== null) return pending;
    const inLine = inLineShort(step, nodes.get(step.nodeId)?.config, copy);
    if (inLine !== null) return inLine;
    const waiting = startWaitingText(step.output, copy.runView, false, step.code);
    // Else a code the product knows by its sentence (`stepSaidText`), never the message with its code in it.
    const text = waiting ? sentenceText(waiting) : stepSaidText(step);
    if (text === null || !said.includes(text)) return text;
    // Said whole above: a repeat group's row names the step it stopped at, any other row keeps the reason alone.
    const inner = step.output?.nodeId;
    if (step.nodeType === "repeat" && typeof inner === "string") return fmt(copy.runView.end.stoppedAt, { step: titleOf(inner) });
    return shortReason(text);
  };
  /** Long questions open on a click or a tap; each by its step and place. */
  let openQuestions = $state(new Set<string>());
  function toggleQuestion(key: string): void {
    const next = new Set(openQuestions);
    if (!next.delete(key)) next.add(key);
    openQuestions = next;
  }
  /** The answer as the run page says it: the act in the reader's words, then the AI's own words as they are. */
  function answerText(decision: DecisionView): string {
    const shown = decisionAct(decision);
    const acts = copy.runView.end.acts;
    if (shown.act === null) return shown.words;
    const mode = shown.mode ? ((copy.values.permissionMode as Record<string, string>)[shown.mode] ?? shown.mode) : null;
    const act = shown.act === "approve" && mode ? fmt(acts.approveIn, { mode }) : acts[shown.act];
    return shown.words ? `${act}: ${shown.words}` : act;
  }
  const view = $derived(timelineEvents(steps, changes, limit));
  const blocks = $derived(blockRows(original, view.entries));
  const folded = new SvelteSet<string>();
  // A graph selection opens a step and moves focus to its line on the next tick.
  $effect.pre(() => {
    const group = open && blocks.get(open);
    if (group) folded.delete(group.first);
  });

  function toggleBlock(first: string, line: HTMLElement): void {
    if (folded.delete(first)) return;
    if (open && blocks.get(open)?.first === first) onToggle?.(open, line);
    folded.add(first);
  }
  /** A change's line has one shape whether it leads to a step or not, so the times stand in one column. */
  const CHANGE_ROW = "min-h-7 min-w-0 items-start gap-2 px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:items-center";
  const nodes = $derived(new Map((definition?.nodes ?? []).map((node) => [node.id, node] as const)));

  function titleOf(nodeId: string): string {
    const node = nodes.get(nodeId) ?? original?.nodes.find((candidate) => candidate.id === nodeId);
    return node ? nodeTitle(node, copy) : nodeId;
  }

  /** A branch a person chose, worded as the step's own line is. */
  function branchOf(nodeId: string, branch: string): string {
    const node = nodes.get(nodeId) ?? original?.nodes.find((candidate) => candidate.id === nodeId);
    return edgeConditionLabel(node, branch, copy, i18n.locale, definition ?? original ?? undefined);
  }

  function clock(value: string): string {
    return formatFlowClock(value, i18n.locale);
  }

  /**
   * What a step's line says beside its name, when it has something to say: a clean-up code's sentence, a code the
   * product knows by its sentence, else the server's message; never the message with its code in it. Nothing while a command
   * whose answer was lost is about to run again: the step's detail says what was lost.
   */
  function stepSaidText(step: WorkflowStepView): string | null {
    if (tellsEarlierAttempt(step) || goesOnAfterLost(step) || stepSaid(step, copy.runView.cleanup.codes) === null) return null;
    // A stop nobody could confirm, confirmed since. The step's panel names the host.
    return confirmedSince(step, null, copy, i18n.locale) ?? failureWords(step, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes).text;
  }
</script>

{#snippet changeLine(change: WorkflowRunChange)}
  <span class="text-muted-foreground w-14 shrink-0 font-mono text-2xs tabular-nums" title={formatFlowDateTime(change.at, i18n.locale)}>{clock(change.at)}</span>
  <!-- Wraps rather than truncates: who changed which step is the whole line. -->
  <span class="min-w-0 flex-1 text-xs break-words" data-testid="workflow-timeline-change-text">{changeText(change, titleOf, copy, branchOf)}</span>
  <span class="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 text-2xs" title={copy.runView.changedMark}>
    <UserPenIcon class="size-3.5" aria-hidden="true" /><span aria-hidden="true">{copy.runView.changed}</span><span class="sr-only">{copy.runView.changedMark}</span>
  </span>
{/snippet}

<div class="grid min-w-0 gap-1" data-testid="workflow-timeline">
  {#if view.dropped > 0}
    <p class="text-muted-foreground text-xs" data-testid="workflow-timeline-dropped">{fmt(copy.runView.timelineDropped, { count: view.dropped })}</p>
  {/if}
  {#if view.entries.length === 0}
    <p class="text-muted-foreground text-sm">{copy.runView.timelineEmpty}</p>
  {:else}
    <!-- The open line's quiet text is one step darker on its band. It is worked out here, above the line that uses it: a property cannot be made of itself. -->
    <ol class="grid min-w-0 gap-0.5 [--quiet-on-band:color-mix(in_oklab,var(--foreground)_12%,var(--muted-foreground))]">
      {#each view.entries as event (event.kind === "step" ? event.step.id : `change:${event.change.revision}:${event.change.at}`)}
        {#if event.kind === "change"}
          {@const change = event.change}
          {@const about = change.newNodeId ?? change.nodeId ?? ""}
          <li class="min-w-0">
            {#if about && nodes.has(about)}
              <Button
                variant="ghost"
                size="sm"
                class={["h-auto w-full justify-start rounded-md text-left font-normal whitespace-normal", CHANGE_ROW, selected === about && "bg-accent"]}
                onclick={() => onSelect(about)}
                data-testid="workflow-timeline-change"
                data-action={change.action}
                data-node-id={about}
              >{@render changeLine(change)}</Button>
            {:else}
              <!-- It leads to no step: a line to read, not a button that is off, which is drawn at half its strength. -->
              <div class={["flex border border-transparent", CHANGE_ROW]} data-testid="workflow-timeline-change" data-action={change.action} data-node-id={about}>{@render changeLine(change)}</div>
            {/if}
          </li>
        {:else}
        {@const step = event.step}
        {@const group = blocks.get(step.id)}
        {#if group?.first === step.id}
          <li class="min-w-0">
            <Button
              variant="ghost"
              size="sm"
              class="bg-surface h-auto min-h-7 w-full min-w-0 justify-start gap-2 px-2 py-1 text-xs pointer-coarse:min-h-11"
              aria-expanded={!folded.has(group.first)}
              onclick={(event: MouseEvent) => toggleBlock(group.first, event.currentTarget as HTMLElement)}
              data-testid="workflow-timeline-block"
              data-call-id={group.call}
              data-pass={group.pass}
            >
              <ChevronDownIcon class={["size-3.5 shrink-0", folded.has(group.first) && "-rotate-90"]} aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate text-left">{fmt(copy.runView.blockCall, { number: group.number, name: group.name })}</span>
              {#if group.pass}<span class="shrink-0">{fmt(copy.runView.passLabel, { pass: group.pass })}</span>{/if}
              <span class="text-muted-foreground shrink-0">{fmt(copy.runView.blockSteps, { count: group.count })}</span>
            </Button>
          </li>
        {/if}
        {#if !group || !folded.has(group.first)}
        {@const node = nodes.get(step.nodeId)}
        {@const elapsed = stepElapsedMs(step, now, runEnd)}
        {@const inner = taskActions(step.nodeType, step.output)}
        {@const decided = taskDecisions(step.nodeType, step.output)}
        {@const decidedHeld = decisionHeldText(step.output, copy)}
        {@const heldView = wouldSendOf(step.output)}
        {@const heldBack = heldView !== null}
        {@const granted = grantedOf(step.output)}
        {@const timed = step.nodeType === "approval" ? approvalTimeText(step.output, copy.approval) : null}
        {@const stopped = stopLines(step, copy.stopRun)}
        {@const claimed = claimLines(step.nodeType, step.output, copy.claimRun, copy.values.stage, TIMELINE_OVERLAPS)}
        {@const found = issueResult(step.nodeType, step.output, copy)}
        {@const isOpen = detail !== undefined && open === step.id}
        {@const title = node ? nodeTitle(node, copy) : typeLabel(step.nodeType, copy)}
        {@const tries = attemptsMade(step)}
        {@const state = stepShownStatus(step.status, step.nodeType, step.branch, step)}
        <li class={["min-w-0", isOpen && "bg-surface outline-line-soft rounded-md outline-1 [--muted-foreground:var(--quiet-on-band)]"]} data-testid={isOpen ? "workflow-timeline-open" : undefined} data-step-id={step.id}>
          <!-- `-top-3 sm:-top-4`: the page's scroller pads its content by as much, and an open line stays at its very edge. Its own colour covers what passes under it. -->
          <Button
            variant="ghost"
            size="sm"
            class={[
              "h-auto min-h-7 w-full min-w-0 justify-start gap-2 rounded-md px-2 py-[3px] text-left font-normal pointer-coarse:min-h-11",
              isOpen && "bg-surface hover:bg-surface aria-expanded:bg-surface dark:hover:bg-surface sticky -top-3 z-[1] sm:-top-4",
            ]}
            aria-expanded={detail ? isOpen : undefined}
            aria-controls={isOpen ? `step-${step.id}` : undefined}
            onclick={(event: MouseEvent) => onToggle?.(step.id, event.currentTarget as HTMLElement)}
            data-testid="workflow-timeline-entry"
            data-node-id={step.nodeId}
            data-status={step.status}
            data-carried={step.carriedFromRunId ? "true" : undefined}
            data-pass={step.pass ?? 0}
          >
            <!-- A carried step ran in the run this one continues: no time of this run is its own. The width stays, so the names line up. -->
            <span class={["text-muted-foreground w-14 shrink-0 font-mono text-2xs tabular-nums", step.carriedFromRunId && "invisible"]} title={step.carriedFromRunId ? undefined : formatFlowDateTime(rowStart(step), i18n.locale)} data-testid="workflow-timeline-time">{clock(rowStart(step))}</span>
            <!-- An open line says its name alone: what went wrong is the first thing under it. -->
            <span class={["min-w-0 flex-1 truncate text-xs", step.carriedFromRunId && "text-muted-foreground", isOpen && "font-medium"]}>{title}{#if !isOpen && saidOf(step)}{" · "}{saidOf(step)}{/if}</span>
            <!-- A step a dry run held back says so in words: its success sent nothing. -->
            {#if heldBack}<span class="text-muted-foreground shrink-0 text-2xs" data-testid="workflow-timeline-not-sent">{heldView ? heldBackWords(heldView, copy).sentence : ""}</span>{/if}
            <!-- A step in a repeat group runs once per pass: each line says which. -->
            {#if (step.pass ?? 0) > 0}<span class="text-muted-foreground shrink-0 text-2xs tabular-nums" data-testid="workflow-timeline-pass">{fmt(copy.runView.passLabel, { pass: step.pass ?? 0 })}</span>{/if}
            {#if tries > 1}<span class="text-muted-foreground shrink-0 text-2xs tabular-nums" data-testid="workflow-timeline-attempts">{fmt(copy.runView.attempts, { count: tries })}</span>{/if}
            {#if step.carriedFromRunId}
              {@const hand = step.carriedFromRunId === byHand}
              <span class="text-muted-foreground shrink-0 text-2xs" title={hand ? copy.nodeRun.byHandMark : copy.runView.carriedMark} data-testid="workflow-timeline-carried">{hand ? copy.nodeRun.byHand : copy.runView.carried}</span>
            {:else if elapsed !== null}<span class="text-muted-foreground shrink-0 text-right text-2xs tabular-nums min-[900px]:min-w-14" data-testid="workflow-timeline-elapsed">{formatElapsed(elapsed, copy.elapsed)}</span>{/if}
            <span class="inline-flex shrink-0 min-[900px]:min-w-22"><StepStatus status={state} iconWhenNarrow={state === "succeeded"} byItself={waitsByItself(step)} /></span>
            {#if detail}<ChevronDownIcon class={["text-muted-foreground size-3.5 motion-safe:transition-[rotate]", isOpen && "rotate-180"]} aria-hidden="true" />{/if}
          </Button>
          {#if inner.length > 0}
            <ol class="text-muted-foreground ms-[4.5rem] grid min-w-0 gap-0.5 border-s ps-2 text-2xs" data-testid="workflow-timeline-actions" aria-label={copy.runView.task.actions}>
              {#each inner as action, index (index)}
                <li class="flex min-w-0 gap-2" data-testid="workflow-timeline-action" data-what={action.what} data-outcome={action.outcome}>
                  <span class="shrink-0 font-mono tabular-nums">{clock(action.at)}</span>
                  <span class="min-w-0 break-words">{stepActionText(action, node, copy, i18n.locale)}</span>
                </li>
              {/each}
            </ol>
          {/if}
          {#if decided.length > 0 || decidedHeld}
            <!-- What the CLI asked and who answered: the question on one line (the whole text on hover), the answer, then why. -->
            <ol class="text-muted-foreground ms-[4.5rem] grid min-w-0 gap-1 border-s ps-2 text-2xs" data-testid="workflow-timeline-decisions" aria-label={copy.runView.task.decisions}>
              {#each decided as decision, index (index)}
                {@const questionKey = `${step.id}:${index}`}
                {@const questionOpen = openQuestions.has(questionKey)}
                <li class="grid min-w-0 gap-0.5" data-testid="workflow-timeline-decision" data-by={decision.by}>
                  <span class="flex min-w-0 gap-2">
                    <span class="text-foreground shrink-0 font-medium" data-testid="workflow-timeline-decision-by">{decisionByText(decision, step.status, copy)}</span>
                    <!-- One line until a click or a tap opens it whole; a second closes it. -->
                    <Button
                      variant="ghost"
                      size="xs"
                      class={["h-auto min-w-0 flex-1 justify-start p-0 text-left text-2xs font-normal hover:bg-transparent pointer-coarse:min-h-11", questionOpen ? "whitespace-pre-wrap wrap-anywhere" : "block truncate"]}
                      title={questionOpen ? undefined : decision.question}
                      aria-expanded={questionOpen}
                      onclick={() => toggleQuestion(questionKey)}
                      data-testid="workflow-timeline-decision-question"
                    >{decision.question}</Button>
                  </span>
                  {#if decision.answer}<span class="text-foreground min-w-0 wrap-anywhere" data-testid="workflow-timeline-decision-answer" data-act={decisionAct(decision).act ?? ""}>{answerText(decision)}</span>{/if}
                  {#if decisionReasonText(decision, copy)}<span class="min-w-0 break-words" data-testid="workflow-timeline-decision-reason">{decisionReasonText(decision, copy)}</span>{/if}
                </li>
              {/each}
              {#if decidedHeld}<li class="min-w-0 break-words" data-testid="workflow-timeline-decision-held">{decidedHeld}</li>{/if}
            </ol>
          {/if}
          {#if isOpen && detail}
            <div id={`step-${step.id}`} role="region" aria-label={fmt(copy.runView.rows.detail, { step: title })} class="min-w-0 pt-1 pe-2 pb-3 ps-[calc(4.5rem+1px)] text-xs">{@render detail(step)}</div>
          {:else}
          {#if granted}
            <!-- Its own line, not the entry's: which permission went to which session is the whole sentence. -->
            <p class="text-muted-foreground flex items-start gap-1.5 ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs break-words" data-testid="workflow-timeline-granted" data-node-id={step.nodeId}>
              <KeyRoundIcon class="mt-px size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0">{grantedText(granted, copy.approval)}</span>
            </p>
          {/if}
          {#if timed?.reminded}
            <p class="text-muted-foreground flex items-start gap-1.5 ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs break-words" data-testid="workflow-timeline-reminded" data-node-id={step.nodeId}>
              <BellRingIcon class="mt-px size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0">{timed.reminded}</span>
            </p>
          {/if}
          {#if timed?.timedOut}
            <p class="text-muted-foreground flex items-start gap-1.5 ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs break-words" data-testid="workflow-timeline-timed-out" data-node-id={step.nodeId}>
              <TimerOffIcon class="mt-px size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0">{timed.timedOut}</span>
            </p>
          {/if}
          {#each stopped as line, index (index)}
            <p class="text-muted-foreground flex items-start gap-1.5 ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs break-words" data-testid="workflow-timeline-stopped" data-node-id={step.nodeId}>
              <PowerIcon class={["mt-px size-3.5 shrink-0", index > 0 && "invisible"]} aria-hidden="true" /><span class="min-w-0">{line}</span>
            </p>
          {/each}
          {#if found}
            <p class="text-muted-foreground ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs wrap-anywhere" data-testid="workflow-issue-summary">{found.summary}</p>
          {/if}
          {#each claimed as line, index (index)}
            <p class="text-muted-foreground flex items-start gap-1.5 ps-[calc(4.5rem+1px)] pe-2 pb-1 text-xs break-words" data-testid="workflow-timeline-claim" data-node-id={step.nodeId}>
              <FlagIcon class={["mt-px size-3.5 shrink-0", index > 0 && "invisible"]} aria-hidden="true" /><span class="min-w-0">{line}</span>
            </p>
          {/each}
          {/if}
        </li>
        {/if}
        {/if}
      {/each}
    </ol>
  {/if}
</div>
