<script lang="ts">
  /**
   * This workflow's runs, newest first. Each opens the run's own screen
   * (`/workflows/runs/:runId`), which draws it on the graph (TC-PDFLOW-015). The list
   * re-reads itself when the fleet stream says workflows moved.
   */
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import TagIcon from "@lucide/svelte/icons/tag";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import TicketIcon from "@lucide/svelte/icons/ticket";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import * as Table from "#lib/components/ui/table/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { subjectHref } from "../queue-text";
  import { workflowsApi } from "../api";
  import type { WorkflowRunView } from "../types";
  import { workflowError } from "../wording";
  import RunKindWord from "./run-kind-word.svelte";
  import RunQueueReason from "./run-queue-reason.svelte";
  import RunStatus from "./run-status.svelte";
  import { onDestroy, onMount } from "svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";

  let { workflowId, reloadKey = 0 }: { workflowId: string; reloadKey?: number } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let runs = $state<WorkflowRunView[]>([]);
  let problem = $state("");
  let loading = $state(false);
  /** What the box holds, and what was asked for: the list is read again when the person submits, not on every key. */
  let typed = $state("");
  let subject = $state("");
  /**
   * Runs that only checked are left out of the list until the person asks (a schedule that finds nothing makes hundreds). The server counts
   * what it left out under the same filters, so the count answers the search too.
   */
  let showQuiet = $state(false);
  let quietHidden = $state(0);

  async function load(): Promise<void> {
    loading = true;
    try {
      const page = await workflowsApi.runs(workflowId, 50, subject, showQuiet);
      runs = page.runs;
      quietHidden = page.quietHidden;
      problem = "";
    } catch (cause) {
      problem = workflowError(cause, copy);
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void reloadKey;
    void workflowId;
    void load();
  });

  const shell = useShellState();
  let stopListening: (() => void) | null = null;
  onMount(() => (stopListening = shell.feed.onWorkflowsChanged(() => void load())));
  onDestroy(() => stopListening?.());

  function triggerLabel(trigger: string): string {
    return (copy.runs.byTrigger as Record<string, string>)[trigger] ?? trigger;
  }

  /** A list with nothing but hidden runs does not say there are no runs. */
  const emptyWords = $derived.by(() => {
    if (quietHidden > 0) return fmt(subject ? copy.runs.searchEmptyQuiet : copy.runs.emptyQuiet, { count: quietHidden });
    return subject ? copy.runs.searchEmpty : copy.runs.empty;
  });

  const columns = $derived<DataTableColumn<WorkflowRunView>[]>([
    { key: "status", icon: CircleDotIcon, label: copy.runs.columns.status, sortable: true },
    { key: "subject", icon: TicketIcon, label: copy.runs.subject, sortable: true, hideBelow: "sm", value: (row) => row.subject?.key ?? "" },
    { key: "trigger", icon: ZapIcon, label: copy.runs.columns.trigger, sortable: true, hideBelow: "sm" },
    { key: "version", icon: TagIcon, label: copy.runs.columns.version, sortable: true, hideBelow: "md" },
    { key: "createdAt", icon: CalendarIcon, label: copy.runs.columns.created, sortable: true },
    { key: "finishedAt", icon: CalendarIcon, label: copy.runs.columns.finished, sortable: true, hideBelow: "md", value: (row) => row.finishedAt ?? "" },
  ]);
</script>

<div class="grid max-w-4xl gap-3" data-testid="workflow-runs">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <!-- One exact key: the runs about that issue, whichever way they began. -->
    <form class="flex min-w-0 items-center gap-2" role="search" onsubmit={(event) => { event.preventDefault(); subject = typed.trim(); void load(); }}>
      <Input class="tap-target w-56 max-w-full" type="search" bind:value={typed} aria-label={copy.runs.searchLabel} placeholder={copy.runs.searchPlaceholder} maxlength={200} data-testid="workflow-runs-search" />
      <Button type="submit" variant="outline" size="sm" class="pointer-coarse:h-11" data-testid="workflow-runs-search-submit"><SearchIcon class="size-4" aria-hidden="true" />{copy.runs.search}</Button>
    </form>
    <div class="flex items-center gap-2" data-testid="workflow-runs-quiet">
      <Switch id="workflow-runs-quiet-switch" checked={showQuiet} onCheckedChange={(value) => { showQuiet = value; void load(); }} class="tap-area" data-testid="workflow-runs-quiet-switch" />
      <Label for="workflow-runs-quiet-switch" class="text-ui font-normal whitespace-nowrap">{copy.runs.quietShow}</Label>
      {#if quietHidden > 0}<span class="text-muted-foreground text-xs whitespace-nowrap tabular-nums" data-testid="workflow-runs-quiet-count">{fmt(copy.runs.quietCount, { count: quietHidden })}</span>{/if}
      <InfoHint label={copy.runs.quietShow} text={copy.runs.quietHint} />
    </div>
    <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={loading} onclick={load}><RefreshCwIcon class="size-4" aria-hidden="true" />{copy.runs.refresh}</Button>
  </div>
  {#if problem}<p class="text-status-danger text-sm">{problem}</p>{/if}
  <DataTable {columns} rows={runs} getKey={(row) => row.id} empty={emptyWords} ariaLabel={copy.editor.tabs.runs} perPage={25}>
    {#snippet row(run, context)}
      <Table.Cell>
        <span class="flex items-center gap-2">
          <a href={`/workflows/runs/${run.id}`} class="pointer-coarse:min-h-11 inline-flex items-center rounded-md" data-testid="workflow-run-link" data-run-id={run.id}><RunStatus status={run.status} /></a>
          <RunKindWord {run} at="workflow-run" class="text-xs" />
          {#if run.checkOnly}<span class="text-muted-foreground text-xs whitespace-nowrap" title={copy.runs.quietHint} data-testid="workflow-run-quiet-word">{copy.runs.quietWord}</span>{/if}
        </span>
        {#if run.queueReason}<div class="mt-1 max-w-80"><RunQueueReason {run} compact /></div>{/if}
        <!-- The subject has no column of its own on a phone, and it is what the list is searched by: it goes under the status there. -->
        {#if run.subject}<span class="text-muted-foreground mt-1 block max-w-48 truncate text-xs sm:hidden" title={run.subject.key} data-testid="workflow-run-subject-inline">{run.subject.key}</span>{/if}
      </Table.Cell>
      <Table.Cell class="text-xs {context.cellClass('subject')}" data-testid="workflow-run-subject">
        {#if run.subject}
          {@const href = subjectHref(run.subject.url)}
          {#if href}
            <a class="hover:underline inline-flex max-w-48 items-center gap-1 truncate" {href} target="_blank" rel="noopener noreferrer" title={run.subject.key}>{run.subject.key}<ExternalLinkIcon class="size-3 shrink-0" aria-hidden="true" /></a>
          {:else}
            <span class="inline-block max-w-48 truncate" title={run.subject.key}>{run.subject.key}</span>
          {/if}
        {/if}
      </Table.Cell>
      <Table.Cell class={context.cellClass("trigger")}>{triggerLabel(run.trigger)}{run.startedByName ? ` · ${run.startedByName}` : ""}</Table.Cell>
      <Table.Cell class="tabular-nums {context.cellClass('version')}">{run.version}</Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs"><a class="hover:underline" href={`/workflows/runs/${run.id}`}>{formatFlowDateTime(run.createdAt, i18n.locale)}</a></Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs {context.cellClass('finishedAt')}">{run.finishedAt ? formatFlowDateTime(run.finishedAt, i18n.locale) : ""}</Table.Cell>
    {/snippet}
  </DataTable>
  <p class="text-muted-foreground text-xs" data-testid="workflow-runs-kept">{copy.runs.kept}</p>
</div>
