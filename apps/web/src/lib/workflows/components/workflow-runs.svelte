<script lang="ts">
  /**
   * This workflow's runs, newest first. A list for now: the run screen that draws a run
   * on the graph comes with the run view (TC-PDFLOW-015).
   */
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import type { WorkflowRunView } from "../types";
  import { workflowError } from "../wording";
  import RunStatus from "./run-status.svelte";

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

  function triggerLabel(trigger: string): string {
    return (copy.runs.byTrigger as Record<string, string>)[trigger] ?? trigger;
  }

  const columns = $derived<DataTableColumn<WorkflowRunView>[]>([
    { key: "status", label: copy.runs.columns.status, sortable: true },
    { key: "trigger", label: copy.runs.columns.trigger, sortable: true, hideBelow: "sm" },
    { key: "version", label: copy.runs.columns.version, sortable: true, hideBelow: "md" },
    { key: "createdAt", label: copy.runs.columns.created, sortable: true },
    { key: "finishedAt", label: copy.runs.columns.finished, sortable: true, hideBelow: "md", value: (row) => row.finishedAt ?? "" },
  ]);
</script>

<div class="grid max-w-4xl gap-3" data-testid="workflow-runs">
  <div class="flex items-center justify-end">
    <Button variant="outline" size="sm" disabled={loading} onclick={load}><RefreshCwIcon class="size-4" aria-hidden="true" />{copy.runs.refresh}</Button>
  </div>
  {#if problem}<p class="text-destructive text-sm">{problem}</p>{/if}
  <DataTable {columns} rows={runs} getKey={(row) => row.id} empty={copy.runs.empty} ariaLabel={copy.editor.tabs.runs} perPage={25}>
    {#snippet row(run, context)}
      <Table.Cell><RunStatus status={run.status} /></Table.Cell>
      <Table.Cell class={context.cellClass("trigger")}>{triggerLabel(run.trigger)}{run.startedByName ? ` · ${run.startedByName}` : ""}</Table.Cell>
      <Table.Cell class="tabular-nums {context.cellClass('version')}">{run.version}</Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs">{formatDateTime(run.createdAt)}</Table.Cell>
      <Table.Cell class="text-muted-foreground text-xs {context.cellClass('finishedAt')}">{run.finishedAt ? formatDateTime(run.finishedAt) : ""}</Table.Cell>
    {/snippet}
  </DataTable>
</div>
