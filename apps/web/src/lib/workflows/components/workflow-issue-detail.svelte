<script lang="ts">
  /**
   * One issue as the workflow knows it: the stage it was last seen in, the run that holds it, its remembered values with
   * when and by which run each was written, and the record of its moves.
   *
   * Beside the list on a wide screen, in its place on a narrow one, never over it: the person goes through several issues.
   *
   * FORGETTING IS THE OWNER'S (`mayForget`), asked first, for one value or for everything. The question says what comes of
   * it: the workflow may take the issue again. A refusal is said in the dialog, above its buttons.
   */
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import EraserIcon from "@lucide/svelte/icons/eraser";
  import XIcon from "@lucide/svelte/icons/x";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { errorCode } from "#lib/dashboard/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { agoText } from "../ago";
  import { workflowsApi } from "../api";
  import { findIssue, moveLines, readProblem, reasonWords, shownValue, stageName, triesParts, valuesOf } from "../issue-memory";
  import { formatFlowDateTime } from "../time";
  import { runStatusLabel, workflowError } from "../wording";
  import type { IssueMove, IssueRecord, IssueStageDefinition } from "../workflow-issues-contract";
  import IssueKey from "./issue-key.svelte";
  import IssueMoves from "./issue-moves.svelte";
  import RunStatus from "./run-status.svelte";

  let {
    workflowId,
    issueKey,
    listed,
    readAt,
    stages,
    mayForget,
    now,
    onClose,
    onForgotten,
  }: {
    workflowId: string;
    issueKey: string;
    /** The issue as the list has it; null when the list's page does not hold it (a link to it, another filter). */
    listed: IssueRecord | null;
    /** Moves with every answer of the list: the record of moves is read again with it. */
    readAt: number;
    stages: readonly IssueStageDefinition[];
    mayForget: boolean;
    now: number;
    onClose: () => void;
    /** What is left about the issue, or null when nothing is. */
    onForgotten: (key: string, left: IssueRecord | null) => void;
  } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.workflows);
  const copy = $derived(words.issueMemory);

  let found = $state<IssueRecord | null>(null);
  /** Why there is no issue to show: not read yet, none, more than the search looked through, or a read that failed. */
  let without = $state<"loading" | "none" | "unknown" | "failed">("loading");
  let moves = $state<IssueMove[] | null>(null);
  let movesProblem = $state<"unsupported" | "failed" | null>(null);
  let whole = $state<string[]>([]);
  let asked = 0;

  const issue = $derived(listed ?? (found?.subject.key === issueKey ? found : null));

  async function loadIssue(key: string): Promise<void> {
    try {
      const answer = await findIssue((cursor) => workflowsApi.issues(workflowId, { search: key, cursor }), key);
      if (key !== issueKey) return;
      found = answer.state === "found" ? answer.issue : null;
      without = answer.state === "found" ? "loading" : answer.state;
    } catch {
      if (key === issueKey) without = "failed";
    }
  }

  async function loadMoves(key: string): Promise<void> {
    const mine = ++asked;
    try {
      const answer = await workflowsApi.issueMoves(workflowId, key);
      if (mine !== asked) return;
      moves = answer;
      movesProblem = null;
    } catch (cause) {
      if (mine === asked) movesProblem = readProblem(cause);
    }
  }

  // Another issue: nothing of the last one is shown under its name.
  $effect(() => {
    void issueKey;
    untrack(() => {
      moves = null;
      movesProblem = null;
      whole = [];
      without = "loading";
      // A question about the last issue is not answered about this one (the browser's Back with the dialog open).
      forgetOpen = false;
    });
  });
  $effect(() => {
    void readAt;
    const key = issueKey;
    const inList = listed;
    untrack(() => {
      // Kept, so that another search in the list does not take the open issue away while it is read.
      if (inList) found = inList;
      else void loadIssue(key);
      void loadMoves(key);
    });
  });

  const values = $derived(issue ? valuesOf(issue) : []);
  const lines = $derived(moveLines(moves ?? [], stages, copy, words.runView.codes));
  const tries = $derived(issue ? triesParts(issue) : null);
  const giveBack = $derived(issue?.giveBack ?? null);

  /** What is asked to be forgotten: one value's name, or null for everything; undefined while nothing is asked. */
  let forgetting = $state<string | null | undefined>(undefined);
  let forgetOpen = $state(false);
  let refusal = $state("");
  function ask(name: string | null): void {
    forgetting = name;
    refusal = "";
    forgetOpen = true;
  }
  async function forget(): Promise<boolean> {
    refusal = "";
    const name = forgetting ?? null;
    const key = issueKey;
    try {
      const { issue: left } = await workflowsApi.forgetIssue(workflowId, key, name === null ? undefined : [name]);
      toast.success(fmt(copy.forget.done, { key }));
      onForgotten(key, left);
      return true;
    } catch (cause) {
      refusal = errorCode(cause) === "NOT_FOUND" ? copy.unsupported : workflowError(cause, words);
      return false;
    }
  }
  /** The value's name where it stands in a sentence of the question; the question itself keeps its words while it closes. */
  const asking = $derived(forgetting ?? "");
</script>

{#snippet runLink(id: string)}
  <a class="inline-flex items-center underline underline-offset-2 pointer-coarse:min-h-11" href={`/workflows/runs/${encodeURIComponent(id)}`} data-testid="workflow-issue-run">{copy.openRun}</a>
{/snippet}

<div class="grid min-w-0 grid-cols-1 gap-4 p-4" data-testid="workflow-issue-detail" data-issue={issueKey}>
  <header class="grid min-w-0 gap-1">
    <div class="flex min-w-0 items-center gap-2">
      <Button variant="ghost" size="icon" class="-ml-2 size-11 shrink-0 min-[900px]:hidden" aria-label={copy.back} title={copy.back} onclick={onClose} data-testid="workflow-issue-back"><ArrowLeftIcon class="size-5" aria-hidden="true" /></Button>
      <h2 class="min-w-0 flex-1 text-base font-semibold">
        {#if issue}<IssueKey subject={issue.subject} testId="workflow-issue-title" />{:else}<span class="block truncate" data-testid="workflow-issue-title">{issueKey}</span>{/if}
      </h2>
      <Button variant="ghost" size="icon" class="size-8 shrink-0 pointer-coarse:size-11 max-[899px]:hidden" aria-label={i18n.t.popups.close} title={i18n.t.popups.close} onclick={onClose} data-testid="workflow-issue-close"><XIcon class="size-4" aria-hidden="true" /></Button>
    </div>
    {#if issue?.subject.title}<p class="text-ui wrap-anywhere" data-testid="workflow-issue-subject-title">{issue.subject.title}</p>{/if}
  </header>

  {#if !issue}
    <div class="grid justify-items-start gap-2 text-sm" data-testid="workflow-issue-without" data-why={without}>
      {#if without === "loading"}<p class="text-muted-foreground">{copy.loading}</p>
      {:else if without === "failed"}
        <p class="text-status-danger">{copy.run.failed}</p>
        <Button variant="outline" size="sm" class="pointer-coarse:h-11" onclick={() => void loadIssue(issueKey)}>{copy.retry}</Button>
      {:else}<p>{fmt(without === "none" ? copy.nothing : copy.notSure, { key: issueKey })}</p>{/if}
    </div>
  {:else}
    {#if issue.claim}
      <p class="text-ui flex flex-wrap items-center gap-x-2" data-testid="workflow-issue-claim">
        <span>{copy.held}{#if issue.claim.from}{" "}{fmt(copy.heldFrom, { stage: stageName(issue.claim.from, stages) })}{/if}</span>
        {@render runLink(issue.claim.runId)}
      </p>
    {/if}
    {#if giveBack}
      <p class="text-status-warning text-ui wrap-anywhere" data-testid="workflow-issue-give-back" data-state={giveBack.state}>
        {[copy.giveBack[giveBack.state], reasonWords(giveBack.code, copy, words.runView.codes), giveBack.nextAt ? fmt(copy.giveBack.next, { time: formatFlowDateTime(giveBack.nextAt, i18n.locale) }) : null].filter(Boolean).join(" ")}
      </p>
    {/if}

    <dl class="text-ui grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
      {#if issue.stage || stages.length > 0}
        <dt class="text-muted-foreground">{copy.columns.stage}</dt>
        <dd class="flex min-w-0 flex-wrap items-center gap-x-1.5" data-testid="workflow-issue-stage">
          {#if issue.stage}
            <span class="wrap-anywhere">{stageName(issue.stage.id, stages)}</span>
            <span class="text-muted-foreground text-xs">{fmt(copy.seen, { age: agoText(issue.stage.seenAt, now, i18n.t) })}</span>
          {:else}<span class="text-muted-foreground">{copy.stageUnknown}</span>{/if}
          <span class="-my-3 inline-flex"><InfoHint label={copy.columns.stage} text={copy.stageHint} /></span>
        </dd>
      {/if}
      <dt class="text-muted-foreground">{copy.columns.lastRun}</dt>
      <dd class="flex min-w-0 flex-wrap items-center gap-x-2" data-testid="workflow-issue-last-run">
        {#if issue.lastRun}
          <a class="inline-flex items-center rounded-md pointer-coarse:min-h-11" href={`/workflows/runs/${encodeURIComponent(issue.lastRun.id)}`}><RunStatus status={issue.lastRun.status} /></a>
          {#if issue.lastRun.finishedAt}<span class="text-muted-foreground text-xs tabular-nums">{formatFlowDateTime(issue.lastRun.finishedAt, i18n.locale)}</span>{/if}
        {:else}<span class="text-muted-foreground">{copy.noRun}</span>{/if}
      </dd>
      {#if tries}
        <dt class="text-muted-foreground">{copy.tries}</dt>
        <dd data-testid="workflow-issue-tries">{tries.length > 0 ? tries.map((part) => fmt(words.outcomes.item, { count: part.count, status: runStatusLabel(part.status, words) })).join(" · ") : copy.noTries}</dd>
      {/if}
    </dl>

    <section class="grid min-w-0 gap-1" aria-labelledby="workflow-issue-values-title">
      <div class="flex min-w-0 items-center justify-between gap-2">
        <h3 id="workflow-issue-values-title" class="text-sm font-medium">{copy.values.title}</h3>
        {#if mayForget}
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" onclick={() => ask(null)} data-testid="workflow-issue-forget-all"><EraserIcon class="size-4" aria-hidden="true" />{copy.forget.all}</Button>
        {/if}
      </div>
      {#if values.length === 0}
        <p class="text-muted-foreground text-ui">{copy.values.none}</p>
      {:else}
        <ul class="divide-line-soft grid min-w-0 divide-y" data-testid="workflow-issue-values">
          {#each values as one (one.name)}
            {@const text = one.value === null ? null : shownValue(one.value, whole.includes(one.name))}
            <li class="flex min-w-0 items-start gap-2 py-2" data-testid="workflow-issue-value" data-name={one.name}>
              <div class="grid min-w-0 flex-1 gap-0.5">
                <span class="text-muted-foreground font-mono text-xs wrap-anywhere">{one.name}</span>
                {#if text}
                  <span class="text-ui whitespace-pre-wrap wrap-anywhere" data-testid="workflow-issue-value-text">{text.text}{#if text.cut}…{/if}</span>
                  {#if text.cut || whole.includes(one.name)}
                    <Button variant="link" size="sm" class="h-auto justify-self-start p-0 text-xs pointer-coarse:h-11" aria-expanded={!text.cut} onclick={() => (whole = text.cut ? [...whole, one.name] : whole.filter((name) => name !== one.name))} data-testid="workflow-issue-value-all">{text.cut ? copy.values.all : copy.values.less}</Button>
                  {/if}
                {:else}
                  <span class="text-muted-foreground text-ui" data-testid="workflow-issue-value-hidden">{copy.values.hidden}</span>
                {/if}
                {#if one.written}
                  <span class="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs tabular-nums" data-testid="workflow-issue-value-written">
                    <time datetime={one.written.at}>{fmt(copy.values.written, { age: agoText(one.written.at, now, i18n.t) })}</time>
                    {#if one.written.runId && one.written.runKept !== false}{@render runLink(one.written.runId)}{:else if one.written.runId}<span>{copy.runGone}</span>{/if}
                  </span>
                {/if}
              </div>
              {#if mayForget}
                <Button variant="ghost" size="icon" class="text-muted-foreground size-8 shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.forget.one, { name: one.name })} title={fmt(copy.forget.one, { name: one.name })} onclick={() => ask(one.name)} data-testid="workflow-issue-forget-one"><EraserIcon class="size-4" aria-hidden="true" /></Button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="grid min-w-0 gap-1" aria-labelledby="workflow-issue-moves-title" data-testid="workflow-issue-record">
      <div class="flex items-center gap-1">
        <h3 id="workflow-issue-moves-title" class="text-sm font-medium">{copy.moves.title}</h3>
        <InfoHint label={copy.moves.title} text={copy.moves.hint} />
      </div>
      {#if movesProblem === "unsupported"}<p class="text-muted-foreground text-ui" data-testid="workflow-issue-moves-unsupported">{copy.moves.unsupported}</p>
      {:else if movesProblem}
        <div class="flex flex-wrap items-center gap-2">
          <p class="text-status-danger text-ui" data-testid="workflow-issue-moves-failed">{copy.moves.failed}</p>
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" onclick={() => void loadMoves(issueKey)}>{copy.retry}</Button>
        </div>
      {/if}
      {#if lines.length > 0}<IssueMoves {lines} {now} />
      {:else if !movesProblem}<p class="text-muted-foreground text-ui" data-testid="workflow-issue-moves-none">{moves === null ? copy.moves.loading : copy.moves.none}</p>{/if}
    </section>
  {/if}
</div>

<ConfirmDialog
  bind:open={forgetOpen}
  title={forgetting === null ? fmt(copy.forget.allTitle, { key: issueKey }) : fmt(copy.forget.oneTitle, { key: issueKey, name: asking })}
  warning={forgetting === null ? copy.forget.allWarning : fmt(copy.forget.oneWarning, { name: asking })}
  confirmLabel={copy.forget.confirm}
  testId="workflow-issue-forget"
  failure={refusal ? refused : undefined}
  onConfirm={forget}
/>
{#snippet refused()}{refusal}{/snippet}
