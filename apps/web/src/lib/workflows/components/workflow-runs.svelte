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
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { workflowsApi } from "../api";
  import type { WorkflowRunView } from "../types";
  import { workflowError } from "../wording";
  import RunStatus from "./run-status.svelte";
  import { onDestroy, onMount } from "svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";

  let { workflowId, reloadKey = 0 }: { workflowId: string; reloadKey?: number } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let runs = $state<WorkflowRunView[]>([]);
  let problem = $state("");
  let loading = $state(false);

  async function load(): Promise<void> {
    loading = true;
    try {
      runs = await workflowsApi.runs(workflowId);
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

  const columns = $derived<DataTableColumn<WorkflowRunView>[]>([
    { key: "status", icon: CircleDotIcon, label: copy.runs.columns.status, sortable: true },
    { key: "trigger", icon: ZapIcon, label: copy.runs.columns.trigger, sortable: true, hideBelow: "sm" },
    { key: "version", icon: TagIcon, label: copy.runs.columns.version, sortable: true, hideBelow: "md" },
    { key: "createdAt", icon: CalendarIcon, label: copy.runs.columns.created, sortable: true },
    { key: "finishedAt", icon: CalendarIcon, label: copy.runs.columns.finished, sortable: true, hideBelow: "md", value: (row) => row.finishedAt ?? "" },
  ]);
</script>

<div class="grid max-w-4xl gap-3" data-testid="workflow-runs">
  <div class="flex items-center justify-end">
    <Button variant="outline" size="sm" disabled={loading} onclick={load}><RefreshCwIcon class="size-4" aria-hidden="true" />{copy.runs.refresh}</Button>
  </div>
  {#if problem}<p class="text-status-danger text-sm">{problem}</p>{/if}
  <DataTable {columns} rows={runs} getKey={(row) => row.id} empty={copy.runs.empty} ariaLabel={copy.editor.tabs.runs} perPage={25}>
    {#snippet row(run, context)}
      <Table.Cell>
        <span class="flex items-center gap-2">
          <a href={`/workflows/runs/${run.id}`} class="rounded-md" data-testid="workflow-run-link" data-run-id={run.id}><RunStatus status={run.status} /></a>
          {#if run.dryRun}<span class="text-muted-foreground text-xs whitespace-nowrap" title={copy.dryRun.wordHint} data-testid="workflow-run-dry-word">{copy.dryRun.word}</span>{/if}
        </span>
      </Table.Cell>
      <Table.Cell class={context.cellClass("trigger")}>{triggerLabel(run.trigger)}{run.startedByName ? ` · ${run.startedByName}` : ""}</Table.Cell>
      <Table.Cell class="tabular-nums {context.cellClass('version')}">{run.version}</Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs"><a class="hover:underline" href={`/workflows/runs/${run.id}`}>{formatFlowDateTime(run.createdAt, i18n.locale)}</a></Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs {context.cellClass('finishedAt')}">{run.finishedAt ? formatFlowDateTime(run.finishedAt, i18n.locale) : ""}</Table.Cell>
    {/snippet}
  </DataTable>
</div>
