<script lang="ts">
  /**
   * The issues a workflow dealt with and what it remembers of each: the stage it was last seen in, the remembered values,
   * the last run about it (`GET /workflows/:id/issues`). One of them opens beside the list, or in its place below 900px
   * (`workflow-issue-detail.svelte`); which one is the page's address (`?tab=issues&issue=<key>`).
   *
   * ⚠ THE SEARCH, THE STAGE AND THE PAGES ARE THE SERVER'S. Nothing filters or sorts the page that is here: a workflow
   * remembers up to 10,000 issues, and the 50 in hand are not "the issues". The order is the server's as well (what
   * changed last comes first), so no column offers to sort.
   *
   * ⚠ NO ISSUES, NOT READ AND NOT SUPPORTED ARE THREE THINGS. A server from before the route answers 404, which says
   * nothing about the workflow's issues.
   */
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import MilestoneIcon from "@lucide/svelte/icons/milestone";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import TicketIcon from "@lucide/svelte/icons/ticket";
  import { onMount, tick, untrack } from "svelte";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { agoText } from "../ago";
  import { workflowsApi } from "../api";
  import { dealsWithIssues, issuesAddress, readProblem, stageName, stagesOf, valuesOf } from "../issue-memory";
  import { workflowError } from "../wording";
  import { ISSUE_PAGE, type IssuePage, type IssueRecord } from "../workflow-issues-contract";
  import IssueKey from "./issue-key.svelte";
  import RunStatus from "./run-status.svelte";
  import WorkflowIssueDetail from "./workflow-issue-detail.svelte";

  let {
    workflowId,
    definition,
    mayForget,
    stacked,
    openKey,
    onOpen,
  }: {
    workflowId: string;
    /** The saved definition: its stages name what the rows show. */
    definition: unknown;
    /** The owner and a fleet administrator, as everything that changes a workflow. */
    mayForget: boolean;
    /** The page's one-column layout: an open issue takes the list's place. */
    stacked: boolean;
    /** The open issue's key, from the address; null for the list alone. */
    openKey: string | null;
    onOpen: (key: string | null) => void;
  } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.workflows);
  const copy = $derived(words.issueMemory);
  const stages = $derived(stagesOf(definition));

  const ALL = "all";
  /** The values named in a row; the rest is a count. */
  const IN_ROW = 2;

  let answer = $state<IssuePage | null>(null);
  let problem = $state<{ kind: "unsupported" | "failed"; text: string } | null>(null);
  let loading = $state(false);
  let typed = $state("");
  let search = $state("");
  let stage = $state(ALL);
  /** Where each page down to this one began: a cursor only leads on, so the way back is remembered. */
  let starts = $state<Array<string | null>>([null]);
  let readAt = $state(0);
  /** Whether the list has been answered once, with issues or with a failure: the open issue waits for that and then finds itself. */
  let heard = $state(false);
  let asked = 0;
  let now = $state(Date.now());

  async function load(): Promise<void> {
    const mine = ++asked;
    loading = true;
    try {
      const read = await workflowsApi.issues(workflowId, { search, stage: stage === ALL ? "" : stage, cursor: starts.at(-1) ?? null });
      if (mine !== asked) return;
      // The last issues of a later page were forgotten or moved to the front: the page before it is the last one now.
      if (read.issues.length === 0 && starts.length > 1) {
        starts = starts.slice(0, -1);
        void load();
        return;
      }
      answer = read;
      problem = null;
      now = Date.now();
      readAt += 1;
    } catch (cause) {
      if (mine !== asked) return;
      const kind = readProblem(cause);
      problem = { kind, text: kind === "unsupported" ? copy.unsupported : answer ? copy.stale : workflowError(cause, words) };
    } finally {
      if (mine === asked) loading = false;
      heard = true;
    }
  }

  /** Another question: its answer begins at its first page, and the rows of the last one do not stand under it. */
  function restart(): void {
    starts = [null];
    answer = null;
    void load();
  }
  function turn(next: Array<string | null>): void {
    starts = next;
    void load();
  }

  const shell = useShellState();
  onMount(() => {
    void load();
    const stop = shell.feed.onWorkflowsChanged(() => void load());
    const clock = setInterval(() => (now = Date.now()), 30_000);
    return () => {
      stop();
      clearInterval(clock);
    };
  });

  const rows = $derived(answer?.issues ?? []);
  const listed = $derived(openKey === null ? null : (rows.find((row) => row.subject.key === openKey) ?? null));
  const from = $derived((starts.length - 1) * ISSUE_PAGE + 1);
  const filtered = $derived(search !== "" || stage !== ALL);
  const hasStages = $derived(stages.length > 0 || rows.some((row) => row.stage !== null));
  const emptyWords = $derived.by(() => {
    if (answer === null) return problem ? "" : copy.loading;
    if (filtered) return copy.noMatch;
    return dealsWithIssues(definition) ? copy.empty : copy.noStep;
  });

  // Beside an open issue the list keeps what a person picks the next one by.
  const columns = $derived<DataTableColumn<IssueRecord>[]>([
    { key: "issue", icon: TicketIcon, label: copy.columns.issue, class: "w-full" },
    ...(hasStages ? [{ key: "stage", icon: MilestoneIcon, label: copy.columns.stage }] : []),
    ...(openKey === null ? [{ key: "values", icon: StickyNoteIcon, label: copy.columns.values, hideBelow: "lg" as const }] : []),
    { key: "lastRun", icon: CircleDotIcon, label: copy.columns.lastRun, hideBelow: openKey === null ? ("sm" as const) : ("xl" as const) },
    ...(openKey === null ? [{ key: "changed", icon: CalendarIcon, label: copy.columns.changed, hideBelow: "md" as const }] : []),
    { key: "open", label: "" },
  ]);

  /** One column: the focus goes with the person, into the issue and back to the row they came from. */
  let last = untrack(() => openKey);
  $effect(() => {
    const key = openKey;
    const before = last;
    last = key;
    if (key === before || !untrack(() => stacked)) return;
    void tick().then(() => {
      const target = key === null ? document.querySelector<HTMLElement>(`[data-issue-open="${CSS.escape(before ?? "")}"]`) : document.querySelector<HTMLElement>("[data-testid='workflow-issue-back']");
      target?.focus();
      if (key === null) target?.scrollIntoView({ block: "center" });
    });
  });

  function follow(event: MouseEvent, key: string): void {
    // A new tab or window is the link's own: the address opens the same issue there.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(key);
  }
  /** A press anywhere on a row opens it; the keyboard and a screen reader have the link at its end. */
  function pressed(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    if (target.closest("a, button") || getSelection()?.toString()) return;
    const key = target.closest("tr")?.querySelector<HTMLElement>("[data-issue-open]")?.dataset.issueOpen;
    if (key) onOpen(key);
  }

  function forgotten(key: string, left: IssueRecord | null): void {
    if (answer) {
      const known = answer.issues.some((row) => row.subject.key === key);
      answer = left
        ? { ...answer, issues: answer.issues.map((row) => (row.subject.key === key ? left : row)) }
        : { ...answer, issues: answer.issues.filter((row) => row.subject.key !== key), total: Math.max(0, answer.total - (known ? 1 : 0)) };
    }
    if (left === null && key === openKey) onOpen(null);
    void load();
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1" data-testid="workflow-issues">
  <!-- ⚠ `relative`, as the panel has it: what is for a screen reader only is placed absolutely, and would otherwise make the
       page around this scroll. -->
  <div class={["relative grid min-w-0 flex-1 grid-cols-1 content-start gap-3 overflow-y-auto p-4", openKey !== null && "max-[899px]:hidden"]} data-testid="workflow-issues-list">
    {#if problem?.kind === "unsupported"}
      <p class="text-ui max-w-prose" data-testid="workflow-issues-unsupported">{problem.text}</p>
    {:else}
      <div class="flex flex-wrap items-center gap-2">
        <form class="flex min-w-0 items-center gap-2 max-sm:w-full" role="search" onsubmit={(event) => { event.preventDefault(); search = typed.trim(); restart(); }}>
          <Input class="tap-target w-56 max-w-full min-w-0 max-sm:flex-1" type="search" bind:value={typed} aria-label={copy.searchLabel} placeholder={words.runs.searchPlaceholder} maxlength={200} data-testid="workflow-issues-search" />
          <Button type="submit" variant="outline" size="sm" class="pointer-coarse:h-11" data-testid="workflow-issues-search-submit"><SearchIcon class="size-4" aria-hidden="true" />{words.runs.search}</Button>
        </form>
        {#if stages.length > 0}
          {@const chosen = stage === ALL ? copy.stageAll : stageName(stage, stages)}
          <Select.Root type="single" value={stage} onValueChange={(next) => { stage = next; restart(); }}>
            <Select.Trigger size="sm" class="max-w-44 min-w-0 pointer-coarse:data-[size=sm]:h-11" aria-label={copy.stageFilter} title={chosen} data-testid="workflow-issues-stage"><SelectName text={chosen} /></Select.Trigger>
            <Select.Content>
              <Select.Item value={ALL}>{copy.stageAll}</Select.Item>
              {#each stages as one (one.id)}<Select.Item value={one.id}><SelectName text={one.label} wrap /></Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        {/if}
        <div class="ms-auto flex items-center gap-1">
          <InfoHint label={words.editor.tabs.issues} text={copy.hint} />
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={loading} onclick={() => void load()} data-testid="workflow-issues-refresh"><RefreshCwIcon class="size-4" aria-hidden="true" />{words.runs.refresh}</Button>
        </div>
      </div>
      {#if problem}
        <div class="flex flex-wrap items-center gap-2" data-testid="workflow-issues-failed">
          <p class="text-status-danger text-sm">{problem.text}</p>
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" onclick={() => void load()}>{copy.retry}</Button>
        </div>
      {/if}
      {#if answer || !problem}
        <!-- The whole row is a target for a pointer; what a keyboard reaches is the link at its end. The sentence of an empty
             list is longer than a phone is wide. -->
        <div role="presentation" class="[&_td[colspan]]:whitespace-normal [&_tr:has([data-issue-open])]:cursor-pointer [&_tr:has([data-open=true])]:bg-state-selected" onclick={pressed}>
          <DataTable {columns} {rows} getKey={(row) => row.subject.key} empty={emptyWords} ariaLabel={words.editor.tabs.issues}>
            {#snippet row(issue, context)}
              {@const values = valuesOf(issue)}
              <Table.Cell class="max-w-0">
                <div class="grid min-w-0 justify-items-start">
                  <IssueKey subject={issue.subject} class="font-medium" />
                  {#if issue.subject.title}<span class="text-muted-foreground block w-full truncate text-xs" data-testid="workflow-issue-row-title">{issue.subject.title}</span>{/if}
                  <span class="text-muted-foreground max-w-full truncate text-xs tabular-nums md:hidden" data-testid="workflow-issue-changed-inline">{fmt(copy.changedAge, { age: agoText(issue.updatedAt, now, i18n.t) })}</span>
                </div>
              </Table.Cell>
              {#if hasStages}
                <Table.Cell class={context.cellClass("stage")} data-testid="workflow-issue-row-stage">
                  {#if issue.stage}
                    <span class="block max-w-40 truncate max-md:max-w-24">{stageName(issue.stage.id, stages)}</span>
                    <span class="text-muted-foreground block text-xs whitespace-nowrap">{fmt(copy.seen, { age: agoText(issue.stage.seenAt, now, i18n.t) })}</span>
                  {/if}
                </Table.Cell>
              {/if}
              {#if openKey === null}
                <Table.Cell class={context.cellClass("values")} data-testid="workflow-issue-row-values">
                  <span class="flex max-w-80 min-w-0 items-center gap-x-3 text-xs">
                    {#each values.slice(0, IN_ROW) as one (one.name)}
                      <span class={["truncate", values.length > 1 ? "max-w-33" : "min-w-0"]}><span class="text-muted-foreground">{one.name}</span> {one.value ?? copy.values.hidden}</span>
                    {/each}
                    {#if values.length > IN_ROW}<span class="text-muted-foreground shrink-0">{fmt(copy.more, { count: values.length - IN_ROW })}</span>{/if}
                  </span>
                </Table.Cell>
              {/if}
              <Table.Cell class={context.cellClass("lastRun")} data-testid="workflow-issue-row-run">
                {#if issue.lastRun}
                  <a class="inline-flex items-center rounded-md pointer-coarse:min-h-11" href={`/workflows/runs/${encodeURIComponent(issue.lastRun.id)}`}><RunStatus status={issue.lastRun.status} /></a>
                {:else}<span class="text-muted-foreground text-xs">{copy.noRun}</span>{/if}
              </Table.Cell>
              {#if openKey === null}<Table.Cell class="text-muted-foreground text-xs tabular-nums {context.cellClass('changed')}">{agoText(issue.updatedAt, now, i18n.t)}</Table.Cell>{/if}
              <Table.Cell class="w-0 text-right">
                <a
                  class="text-muted-foreground hover:bg-state-hover hover:text-foreground inline-flex size-8 items-center justify-center rounded-md pointer-coarse:size-11"
                  href={issuesAddress(workflowId, issue.subject.key)}
                  aria-label={fmt(copy.open, { key: issue.subject.key })}
                  aria-current={issue.subject.key === openKey ? "true" : undefined}
                  data-testid="workflow-issue-open"
                  data-issue-open={issue.subject.key}
                  data-open={issue.subject.key === openKey}
                  onclick={(event) => follow(event, issue.subject.key)}
                ><ChevronRightIcon class="size-4" aria-hidden="true" /></a>
              </Table.Cell>
            {/snippet}
          </DataTable>
        </div>
      {/if}
      {#if answer && answer.issues.length > 0}
        <div class="flex items-center gap-1" data-testid="workflow-issues-pages">
          <span class="text-muted-foreground text-xs tabular-nums" data-testid="workflow-issues-range">{fmt(copy.range, { from, to: from + answer.issues.length - 1, total: answer.total })}</span>
          {#if starts.length > 1 || answer.cursor !== null}
            <Button variant="ghost" size="icon" class="ms-auto size-8 pointer-coarse:size-11" aria-label={copy.newer} title={copy.newer} disabled={loading || starts.length === 1} onclick={() => turn(starts.slice(0, -1))} data-testid="workflow-issues-newer"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
            <Button variant="ghost" size="icon" class="size-8 pointer-coarse:size-11" aria-label={copy.older} title={copy.older} disabled={loading || answer.cursor === null} onclick={() => turn([...starts, answer?.cursor ?? null])} data-testid="workflow-issues-older"><ChevronRightIcon class="size-4" aria-hidden="true" /></Button>
          {/if}
        </div>
      {/if}
    {/if}
  </div>
  {#if openKey !== null && heard && problem?.kind !== "unsupported"}
    <aside class="relative min-w-0 overflow-y-auto border-l max-[899px]:w-full max-[899px]:border-l-0 min-[900px]:w-[min(26rem,50%)] min-[900px]:shrink-0" aria-label={openKey} data-testid="workflow-issue-panel">
      <WorkflowIssueDetail {workflowId} issueKey={openKey} {listed} {readAt} {stages} {mayForget} {now} onClose={() => onOpen(null)} onForgotten={forgotten} />
    </aside>
  {:else if openKey !== null && stacked}
    <!-- The list is out of sight here, so what it would say stands in its place. -->
    <p class="text-ui p-4 min-[900px]:hidden" data-testid="workflow-issues-instead">{problem ? problem.text : copy.loading}</p>
  {/if}
</div>
