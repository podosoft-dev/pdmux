<script lang="ts">
  /**
   * The workflow list, inside the product shell so the fleet stays on the left.
   *
   * Every change re-reads the list (`app:workflows`) instead of patching rows in place:
   * the API's answer carries the summary numbers (last run, the day's counts) that only
   * it can compute.
   */
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import HashIcon from "@lucide/svelte/icons/hash";
  import ToggleRightIcon from "@lucide/svelte/icons/toggle-right";
  import TypeIcon from "@lucide/svelte/icons/type";
  import UserIcon from "@lucide/svelte/icons/user";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { goto, invalidate, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import InfoIcon from "@lucide/svelte/icons/info";
  import ListIcon from "@lucide/svelte/icons/list";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PlayIcon from "@lucide/svelte/icons/play";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import PageHeading from "#lib/dashboard/components/page-heading.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import ImportDialog from "#lib/workflows/components/import-dialog.svelte";
  import RunDialog from "#lib/workflows/components/run-dialog.svelte";
  import RunStatus from "#lib/workflows/components/run-status.svelte";
  import TemplateGallery from "#lib/workflows/components/template-gallery.svelte";
  import WorkflowStatusBoard from "#lib/workflows/components/workflow-status-board.svelte";
  import { typeLabel } from "#lib/workflows/node-form.js";
  import { nodeIcon } from "#lib/workflows/node-icons.js";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import type { WorkflowDetail, WorkflowSummary } from "#lib/workflows/types.js";
  import { downloadJson, exportFileName, workflowError } from "#lib/workflows/wording.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);

  let galleryOpen = $state(false);
  let importOpen = $state(false);
  let deleting = $state<WorkflowSummary | null>(null);
  let deleteOpen = $state(false);
  let running = $state<WorkflowDetail | null>(null);
  let runOpen = $state(false);
  let toggling = $state<string | null>(null);
  /**
   * The list or the runs in progress. Kept in `?tab=` so a link (the inbox, a bookmark) can
   * open the status — written with a shallow `replaceState`, because a navigation would
   * re-run the shell's loader for a tab switch (see `mobile-view.svelte.ts`).
   */
  let view = $state(untrack(() => (page.url.searchParams.get("tab") === "status" ? "status" : "list")));
  /** The page's count until the board under the status tab reports its own. */
  let reportedCount = $state<number | null>(null);
  const activeCount = $derived(reportedCount ?? data.activeCount);

  function chooseView(next: string): void {
    view = next;
    const url = new URL(page.url.href);
    if (next === "status") url.searchParams.set("tab", "status");
    else url.searchParams.delete("tab");
    replaceState(url, page.state);
  }

  const isAdmin = $derived(data.user.role === "admin");
  /** The API's rule (owner or fleet administrator), mirrored to hide controls that would 403. */
  function mayChange(row: WorkflowSummary): boolean {
    return row.ownerId === data.user.id || data.canManage;
  }

  const columns = $derived<DataTableColumn<WorkflowSummary>[]>([
    { key: "name", icon: TypeIcon, label: copy.columns.name, sortable: true },
    { key: "triggerType", icon: ZapIcon, label: copy.columns.trigger, sortable: true, hideBelow: "sm", value: (row) => typeLabel(row.triggerType, copy) },
    { key: "enabled", icon: ToggleRightIcon, label: copy.columns.enabled, class: "w-16" },
    { key: "lastRun", icon: CalendarIcon, label: copy.columns.lastRun, sortable: true, hideBelow: "md", value: (row) => row.lastRun?.createdAt ?? "" },
    { key: "last24h", icon: HashIcon, label: copy.columns.last24h, hideBelow: "lg" },
    { key: "ownerName", icon: UserIcon, label: copy.columns.owner, sortable: true, hideBelow: "lg" },
    { key: "actions", label: copy.columns.actions, class: "w-12 text-right" },
  ]);

  async function refresh(): Promise<void> {
    await invalidate("app:workflows");
  }

  async function toggle(row: WorkflowSummary, enabled: boolean): Promise<void> {
    toggling = row.id;
    try {
      await workflowsApi.setEnabled(row.id, enabled);
      toast.success(fmt(enabled ? copy.turnedOn : copy.turnedOff, { name: row.name }));
      await refresh();
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    } finally {
      toggling = null;
    }
  }

  async function duplicate(row: WorkflowSummary): Promise<void> {
    try {
      const source = await workflowsApi.get(row.id);
      const name = fmt(copy.copyName, { name: source.definition.name }).slice(0, 120);
      const created = await workflowsApi.create({ ...source.definition, name });
      toast.success(fmt(copy.created, { name: created.name }));
      await refresh();
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    }
  }

  async function exportOne(row: WorkflowSummary): Promise<void> {
    try {
      downloadJson(await workflowsApi.exportDefinition(row.id), exportFileName(row.name));
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    }
  }

  async function openRun(row: WorkflowSummary): Promise<void> {
    try {
      running = await workflowsApi.get(row.id);
      runOpen = true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    }
  }

  async function confirmDelete(): Promise<boolean> {
    const row = deleting;
    if (!row) return true;
    try {
      await workflowsApi.remove(row.id);
      toast.success(fmt(copy.deleted, { name: row.name }));
      await refresh();
      return true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
      return false;
    }
  }
</script>

<svelte:head><title>{copy.title} · PDMux</title></svelte:head>

<!-- The shell owns the viewport, so this column owns its own scrolling (ARCHITECTURE §7). -->
<div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-4 sm:p-6" data-testid="workflows-page" data-pdmux-region="page">
  <PageHeading icon={WorkflowIcon} title={copy.title} help={copy.help} testId="workflows-title">
    {#if data.state !== "unavailable"}
      <div class="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onclick={() => (importOpen = true)} data-testid="workflow-import-open">
          <UploadIcon class="size-4" aria-hidden="true" />{copy.import}
        </Button>
        <Button size="sm" onclick={() => (galleryOpen = true)} data-testid="workflow-new">
          <PlusIcon class="size-4" aria-hidden="true" />{copy.new}
        </Button>
      </div>
    {/if}
  </PageHeading>

  {#if data.state === "unavailable"}
    <Alert.Root data-testid="workflows-unavailable"><Alert.Description>{copy.unavailable}</Alert.Description></Alert.Root>
  {:else}
    <Tabs.Root value={view} onValueChange={chooseView} class="flex min-h-0 flex-col gap-4">
      <Tabs.List class="shrink-0">
        <Tabs.Trigger value="list" data-testid="workflows-tab-list"><ListIcon aria-hidden="true" />{copy.tabs.list}</Tabs.Trigger>
        <Tabs.Trigger value="status" data-testid="workflows-tab-status">
          <ActivityIcon aria-hidden="true" />{copy.tabs.status}
          {#if activeCount}<span data-testid="workflows-active-count" class="bg-primary text-primary-foreground rounded-full px-1.5 text-[0.6875rem] tabular-nums" aria-label={fmt(copy.board.activeCount, { count: activeCount })}>{activeCount}</span>{/if}
        </Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="list" class="flex flex-col gap-4">
        {#if !data.runsEnabled}
          <Alert.Root data-testid="workflows-disabled">
            <InfoIcon aria-hidden="true" />
            <Alert.Description class="flex flex-wrap items-center gap-2">
              <span>{copy.disabledNotice}</span>
              {#if isAdmin}<a class="underline underline-offset-4" href="/admin/settings">{copy.disabledLink}</a>{/if}
            </Alert.Description>
          </Alert.Root>
        {/if}
        {#if data.state === "failed"}
          <Alert.Root variant="destructive" data-testid="workflows-failed"><Alert.Description>{copy.loadFailed}</Alert.Description></Alert.Root>
        {:else}
          <div class="w-full max-w-6xl" data-testid="workflows-table">
            <DataTable {columns} rows={data.workflows} getKey={(row) => row.id} empty={copy.empty} ariaLabel={copy.title} perPage={25}>
              {#snippet row(workflow, context)}
                <Table.Cell class="max-w-0 min-w-32 font-medium">
                  <a class="block truncate hover:underline" href={`/workflows/${workflow.id}`} data-testid="workflow-row-name" data-workflow-id={workflow.id}>{workflow.name}</a>
                </Table.Cell>
                {@const TriggerIcon = nodeIcon(workflow.triggerType)}
                <Table.Cell class={context.cellClass("triggerType")}>
                  <span class="inline-flex items-center gap-1.5" data-testid="workflow-row-trigger"><TriggerIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />{typeLabel(workflow.triggerType, copy)}</span>
                </Table.Cell>
                <Table.Cell>
                  <Switch
                    checked={workflow.enabled}
                    disabled={!mayChange(workflow) || toggling === workflow.id}
                    aria-label={fmt(copy.enabledLabel, { name: workflow.name })}
                    data-testid="workflow-row-enabled"
                    onCheckedChange={(checked) => toggle(workflow, checked)}
                  />
                </Table.Cell>
                <Table.Cell class={context.cellClass("lastRun")}>
                  {#if workflow.lastRun}
                    <span class="flex flex-wrap items-center gap-2">
                      <RunStatus status={workflow.lastRun.status} />
                      <span class="text-muted-foreground text-xs">{formatFlowDateTime(workflow.lastRun.createdAt, i18n.locale)}</span>
                    </span>
                  {:else}
                    <span class="text-muted-foreground">{copy.never}</span>
                  {/if}
                </Table.Cell>
                <Table.Cell class="text-muted-foreground tabular-nums {context.cellClass('last24h')}" data-testid="workflow-row-24h">
                  {fmt(copy.last24h, { ok: workflow.last24h.succeeded, failed: workflow.last24h.failed })}
                </Table.Cell>
                <Table.Cell class="text-muted-foreground {context.cellClass('ownerName')}">{workflow.ownerName}</Table.Cell>
                <Table.Cell class="text-right">
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger>
                      {#snippet child({ props })}
                        <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={fmt(copy.actions.menu, { name: workflow.name })} data-testid="workflow-row-actions">
                          <EllipsisIcon class="size-4" aria-hidden="true" />
                        </Button>
                      {/snippet}
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Content align="end">
                      {#if mayChange(workflow)}
                        <DropdownMenu.Item onSelect={() => openRun(workflow)} data-testid="workflow-action-run"><PopupIcon icon={PlayIcon} />{copy.actions.run}</DropdownMenu.Item>
                      {/if}
                      <DropdownMenu.Item onSelect={() => goto(`/workflows/${workflow.id}`)} data-testid="workflow-action-edit"><PopupIcon icon={PencilIcon} />{copy.actions.edit}</DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => duplicate(workflow)} data-testid="workflow-action-duplicate"><PopupIcon icon={CopyIcon} />{copy.actions.duplicate}</DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => exportOne(workflow)} data-testid="workflow-action-export"><PopupIcon icon={DownloadIcon} />{copy.actions.export}</DropdownMenu.Item>
                      {#if mayChange(workflow)}
                        <DropdownMenu.Separator />
                        <DropdownMenu.Item class="text-destructive" onSelect={() => { deleting = workflow; deleteOpen = true; }} data-testid="workflow-action-delete"><PopupIcon icon={Trash2Icon} />{copy.actions.delete}</DropdownMenu.Item>
                      {/if}
                    </DropdownMenu.Content>
                  </DropdownMenu.Root>
                </Table.Cell>
              {/snippet}
            </DataTable>
          </div>
        {/if}
      </Tabs.Content>
      <Tabs.Content value="status">
        <WorkflowStatusBoard onCount={(count) => (reportedCount = count)} />
      </Tabs.Content>
    </Tabs.Root>
  {/if}
</div>

<TemplateGallery bind:open={galleryOpen} />
<ImportDialog bind:open={importOpen} />
{#if running}
  <RunDialog bind:open={runOpen} workflowId={running.id} name={running.name} inputs={running.definition.inputs} onStarted={() => void refresh()} />
{/if}
<ConfirmDialog
  bind:open={deleteOpen}
  title={copy.deleteTitle}
  warning={copy.deleteWarning}
  label={deleting?.name ?? ""}
  confirmLabel={copy.actions.delete}
  testId="workflow-delete"
  onConfirm={confirmDelete}
/>
