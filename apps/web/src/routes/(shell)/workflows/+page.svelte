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
  import { goto, invalidate, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { onMount, untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import InfoIcon from "@lucide/svelte/icons/info";
  import ListIcon from "@lucide/svelte/icons/list";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import EyeIcon from "@lucide/svelte/icons/eye";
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
  import PageHeader from "#lib/components/page-header.svelte";
  import { DEFAULT_PERIOD, OUTCOME_PERIODS, outcomesFor, readPeriod, typicalText, writePeriod, type OutcomePeriodDays } from "#lib/workflows/outcome-period.js";
  import type { WorkflowOutcomes } from "#lib/workflows/types.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import SearchIcon from "@lucide/svelte/icons/search";
  import { outcomeParts } from "#lib/workflows/queue-text.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import ImportDialog from "#lib/workflows/components/import-dialog.svelte";
  import RunDialog from "#lib/workflows/components/run-dialog.svelte";
  import RunStatus from "#lib/workflows/components/run-status.svelte";
  import TemplateGallery from "#lib/workflows/components/template-gallery.svelte";
  import WorkflowStatusBoard from "#lib/workflows/components/workflow-status-board.svelte";
  import WorkflowPaused from "#lib/workflows/components/workflow-paused.svelte";
  import { followSwitch } from "#lib/workflows/self-pause.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { typeLabel } from "#lib/workflows/node-form.js";
  import { nodeIcon } from "#lib/workflows/node-icons.js";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import type { WorkflowDetail, WorkflowSummary } from "#lib/workflows/types.js";
  import { downloadJson, exportFileName, workflowError } from "#lib/workflows/wording.js";
  import type { PageData } from "./$types";
  import OriginFilter from "#lib/team-shares/origin-filter.svelte";
  import ShareBadge from "#lib/team-shares/share-badge.svelte";
  import { ALL_ORIGINS, isTeamEntry, matchesOrigin, sharingOf, type OriginChoice } from "#lib/team-shares/list-origin.js";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const shell = useShellState();

  /**
   * The list as it was read since the page was loaded: a run can pause its own workflow, and then nobody here pressed
   * anything. Null again with every load, which is the newer one.
   */
  let read = $state.raw<WorkflowSummary[] | null>(null);
  const workflows = $derived(read ?? data.workflows);
  const following = followSwitch({ id: () => "list", read: () => workflowsApi.list(), show: (rows) => (read = rows) });
  $effect.pre(() => {
    void data.workflows;
    following.pressed();
    read = null;
  });
  onMount(() => shell.feed.onWorkflowsChanged(() => {
    if (data.state === "ok") void following.changed();
  }));

  let period = $state<OutcomePeriodDays>(DEFAULT_PERIOD);
  /** The counts over a period other than the list's own (the server's default, 7 days), read when it is chosen and each time the list is. */
  let counted = $state<Map<string, WorkflowOutcomes>>(new Map());
  function choosePeriod(days: OutcomePeriodDays): void {
    period = days;
    writePeriod(days);
  }
  async function readCounts(asked: OutcomePeriodDays): Promise<void> {
    try {
      const rows = await workflowsApi.list(asked);
      if (asked === period) counted = new Map(rows.flatMap((row) => (row.outcomes ? [[row.id, row.outcomes] as const] : [])));
    } catch {
      // The cells stay empty (outcomesFor): another period's numbers are never drawn under this one's name.
    }
  }
  // The remembered choice is this device's, so it is read in the browser, before the effect below first runs.
  onMount(() => {
    period = readPeriod();
  });
  $effect(() => {
    void workflows;
    const asked = period;
    if (asked !== DEFAULT_PERIOD) untrack(() => void readCounts(asked));
  });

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
  /** One search field over the names; the table sorts and pages what it finds. */
  let query = $state("");
  const shown = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase(i18n.locale);
    const listed = workflows.filter((row) => matchesOrigin(sharingOf(row), origin));
    return needle ? listed.filter((row) => row.name.toLocaleLowerCase(i18n.locale).includes(needle)) : listed;
  });
  /** Team sharing: the filter over where each workflow comes from (absent with the switch off). */
  let origin = $state<OriginChoice>(ALL_ORIGINS);
  const origins = $derived(workflows.map((row) => sharingOf(row)));
  /** The API's rule (owner or fleet administrator), mirrored to hide controls that would 403. */
  function mayChange(row: WorkflowSummary): boolean {
    return !isTeamEntry(sharingOf(row)) && (row.ownerId === data.user.id || data.canManage);
  }
  /**
   * A workflow a team shares with me is its owner's to edit, copy, export or delete: a shared one carries
   * no capability field, so the menu offers only opening it, and running it when shared at run.
   */
  function sharedLevel(row: WorkflowSummary): "view" | "run" | null {
    const sharing = sharingOf(row);
    return sharing?.origin === "team" ? (sharing.share?.level === "run" ? "run" : "view") : null;
  }

  const columns = $derived<DataTableColumn<WorkflowSummary>[]>([
    { key: "name", icon: TypeIcon, label: copy.columns.name, sortable: true },
    { key: "triggerType", icon: ZapIcon, label: copy.columns.trigger, sortable: true, hideBelow: "sm", value: (row) => typeLabel(row.triggerType, copy) },
    { key: "enabled", icon: ToggleRightIcon, label: copy.columns.enabled, class: "w-16" },
    { key: "lastRun", icon: CalendarIcon, label: copy.columns.lastRun, sortable: true, hideBelow: "md", value: (row) => row.lastRun?.createdAt ?? "" },
    { key: "outcomes", icon: HashIcon, label: copy.outcomes.title, head: outcomesHead, hideBelow: "xl" },
    { key: "ownerName", icon: UserIcon, label: copy.columns.owner, sortable: true, hideBelow: "lg" },
    { key: "actions", label: copy.columns.actions, class: "w-12 text-right" },
  ]);

  async function refresh(): Promise<void> {
    await invalidate("app:workflows");
  }

  async function toggle(row: WorkflowSummary, enabled: boolean): Promise<void> {
    toggling = row.id;
    following.pressed();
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

<!-- A column with its own head draws its icon itself (`DataTable` ignores `icon` then), as the table draws the others. -->
{#snippet outcomesHead()}
  <span class="inline-flex items-center gap-1 align-top"><LabelIcon icon={HashIcon} class="text-muted-foreground size-3.5" />{copy.outcomes.title}<InfoHint label={copy.outcomes.title} text={copy.outcomes.help} /></span>
{/snippet}

<svelte:head><title>{copy.title} · PDMux</title></svelte:head>

<!--
  The shell owns the viewport, so this page owns its scrolling (ARCHITECTURE §7). The header and
  its tabs stay put over the scrolling list (2026-12 redesign): the page header, then one search
  field and the table at the page's width.
-->
{#snippet tabTrigger(value: string, Icon: typeof ListIcon, label: string, testId: string)}
  <Tabs.Trigger
    {value}
    class="text-muted-foreground data-[state=active]:text-foreground data-[state=active]:border-foreground h-10 flex-none rounded-none border-0 border-b-2 border-transparent px-0 text-ui data-[state=active]:bg-transparent data-[state=active]:shadow-none dark:data-[state=active]:bg-transparent pointer-coarse:h-11"
    data-testid={testId}
  >
    <Icon class="size-4" aria-hidden="true" />{label}
    {#if value === "status" && activeCount}<span data-testid="workflows-active-count" class="bg-muted text-muted-foreground rounded-full px-1.5 text-2xs tabular-nums" aria-label={fmt(copy.board.activeCount, { count: activeCount })}>{activeCount}</span>{/if}
  </Tabs.Trigger>
{/snippet}

<div class="flex h-full min-h-0 flex-col" data-testid="workflows-page" data-pdmux-region="page">
  <Tabs.Root value={view} onValueChange={chooseView} class="flex min-h-0 flex-1 flex-col gap-0">
    <div class="shrink-0 border-b px-4 pt-3 sm:px-6" data-testid="workflows-title">
      <PageHeader title={copy.title} class="gap-1">
        {#snippet status()}<InfoHint label={copy.title} text={copy.help} />{/snippet}
        {#snippet actions()}
          {#if data.state !== "unavailable"}
            <Button variant="outline" size="sm" class="pointer-coarse:h-11" onclick={() => (importOpen = true)} data-testid="workflow-import-open">
              <UploadIcon class="size-4" aria-hidden="true" />{copy.import}
            </Button>
            <Button size="sm" class="pointer-coarse:h-11" onclick={() => (galleryOpen = true)} data-testid="workflow-new">
              <PlusIcon class="size-4" aria-hidden="true" />{copy.new}
            </Button>
          {/if}
        {/snippet}
        {#snippet tabs()}
          {#if data.state !== "unavailable"}
            <Tabs.List class="h-10 gap-5 rounded-none bg-transparent p-0 pointer-coarse:h-11">
              {@render tabTrigger("list", ListIcon, copy.tabs.list, "workflows-tab-list")}
              {@render tabTrigger("status", ActivityIcon, copy.tabs.status, "workflows-tab-status")}
            </Tabs.List>
          {/if}
        {/snippet}
      </PageHeader>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-4 sm:px-6">
  {#if data.state === "unavailable"}
    <Alert.Root data-testid="workflows-unavailable"><Alert.Description>{copy.unavailable}</Alert.Description></Alert.Root>
  {:else}
      <Tabs.Content value="list" class="flex flex-col gap-4">
        {#if !data.runsEnabled}
          <Alert.Root data-testid="workflows-disabled">
            <InfoIcon aria-hidden="true" />
            <Alert.Description class="flex flex-wrap items-center gap-2">
              <span>{copy.disabledNotice}</span>
              <!-- Its own line in the notice, so a finger aims at it: 44px to press on touch, drawn as the words. -->
              {#if isAdmin}<a class="tap-area underline underline-offset-4" href="/admin/settings" data-testid="workflows-disabled-settings">{copy.disabledLink}</a>{/if}
            </Alert.Description>
          </Alert.Root>
        {/if}
        {#if data.state === "failed"}
          <Alert.Root variant="destructive" data-testid="workflows-failed"><Alert.Description>{copy.loadFailed}</Alert.Description></Alert.Root>
        {:else}
          <div class="flex flex-wrap items-center gap-3">
          <div class="relative w-full sm:max-w-sm">
            <SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" aria-hidden="true" />
            <Input type="search" bind:value={query} placeholder={copy.search} aria-label={copy.search} class="tap-target pl-8" data-testid="workflows-search" />
          </div>
          <OriginFilter items={origins} bind:value={origin} testId="workflows-origin" />
          <!-- The numbers this chooses stand in a column that is not drawn below xl, so the control is not either. -->
          <div role="group" aria-label={copy.outcomes.periodLabel} class="hidden items-center gap-1 xl:flex" data-testid="workflows-period">
            {#each OUTCOME_PERIODS as days (days)}
              <Button variant={period === days ? "secondary" : "ghost"} size="sm" aria-pressed={period === days} onclick={() => choosePeriod(days)} data-testid={`workflows-period-${days}`}>{fmt(copy.outcomes.period, { count: days })}</Button>
            {/each}
          </div>
          </div>
          <div class="w-full" data-testid="workflows-table">
            <DataTable {columns} rows={shown} getKey={(row) => row.id} empty={query.trim() && workflows.length > 0 ? copy.noMatch : copy.empty} ariaLabel={copy.title} perPage={25}>
              {#snippet row(workflow, context)}
                <Table.Cell class="max-w-0 min-w-32 font-medium">
                  <a class="block truncate hover:underline pointer-coarse:leading-11" href={`/workflows/${workflow.id}`} data-testid="workflow-row-name" data-workflow-id={workflow.id}>{workflow.name}</a>
                  <!-- The "last run" column is not drawn on a narrow screen, so the line that says a quiet workflow is still checking sits here, under the name. -->
                  {#if workflow.lastCheckedAt}
                    <span class="text-muted-foreground block truncate text-xs md:hidden" data-testid="workflow-row-last-checked-narrow">{fmt(copy.listColumn.lastChecked, { time: formatFlowDateTime(workflow.lastCheckedAt, i18n.locale) })}</span>
                  {/if}
                  <ShareBadge sharing={sharingOf(workflow)} testId="workflow-row-share" />
                  <WorkflowPaused {workflow} place="row" />
                  {#if workflow.concurrencyGroup && workflow.concurrencyGroup.waiting > 0}
                    <span class="text-muted-foreground block text-xs font-normal break-words whitespace-normal" data-testid="workflow-row-group-waiting">{fmt(copy.groupWait.listWaiting, { group: workflow.concurrencyGroup.name, count: workflow.concurrencyGroup.waiting })}</span>
                  {/if}
                </Table.Cell>
                {@const TriggerIcon = nodeIcon(workflow.triggerType)}
                <Table.Cell class={context.cellClass("triggerType")}>
                  <span class="inline-flex items-center gap-1.5" data-testid="workflow-row-trigger"><TriggerIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />{typeLabel(workflow.triggerType, copy)}</span>
                </Table.Cell>
                <Table.Cell>
                  <Switch
                    class="tap-area"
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
                    <span class="text-muted-foreground">{copy.listColumn.noRuns}</span>
                  {/if}
                  <!-- Runs that only checked are left out of the run lists, so this is where a quiet workflow shows that it is still checking. -->
                  {#if workflow.lastCheckedAt}
                    <span class="text-muted-foreground block text-xs" data-testid="workflow-row-last-checked">{fmt(copy.listColumn.lastChecked, { time: formatFlowDateTime(workflow.lastCheckedAt, i18n.locale) })}</span>
                  {/if}
                </Table.Cell>
                <!-- Quiet numbers: no colour, and only what is not zero; the second line is the typical time, or says no run ended (never a 0). -->
                <Table.Cell class="text-muted-foreground text-xs tabular-nums {context.cellClass('outcomes')}" data-testid="workflow-row-7d" data-days={period}>
                  {@const outcomes = outcomesFor(period, workflow.outcomes, counted.get(workflow.id))}
                  {outcomeParts(outcomes, copy).join(" · ")}
                  {#if outcomes}
                    {@const typical = typicalText(outcomes, copy.outcomes, copy.elapsed)}
                    {#if typical}<span class="block" data-testid="workflow-row-typical">{typical}</span>{/if}
                  {/if}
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
                      {#if mayChange(workflow) || sharedLevel(workflow) === "run"}
                        <DropdownMenu.Item onSelect={() => openRun(workflow)} data-testid="workflow-action-run"><PopupIcon icon={PlayIcon} />{copy.actions.run}</DropdownMenu.Item>
                      {/if}
                      {#if sharedLevel(workflow)}
                        <DropdownMenu.Item onSelect={() => goto(`/workflows/${workflow.id}`)} data-testid="workflow-action-open"><PopupIcon icon={EyeIcon} />{i18n.t.teamShares.list.open}</DropdownMenu.Item>
                      {:else}
                      <DropdownMenu.Item onSelect={() => goto(`/workflows/${workflow.id}`)} data-testid="workflow-action-edit"><PopupIcon icon={PencilIcon} />{copy.actions.edit}</DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => duplicate(workflow)} data-testid="workflow-action-duplicate"><PopupIcon icon={CopyIcon} />{copy.actions.duplicate}</DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => exportOne(workflow)} data-testid="workflow-action-export"><PopupIcon icon={DownloadIcon} />{copy.actions.export}</DropdownMenu.Item>
                      {/if}
                      {#if mayChange(workflow)}
                        <DropdownMenu.Separator />
                        <DropdownMenu.Item variant="destructive" onSelect={() => { deleting = workflow; deleteOpen = true; }} data-testid="workflow-action-delete"><PopupIcon icon={Trash2Icon} />{copy.actions.delete}</DropdownMenu.Item>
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
  {/if}
    </div>
  </Tabs.Root>
</div>

<TemplateGallery bind:open={galleryOpen} hosts={data.hosts} />
<ImportDialog bind:open={importOpen} />
{#if running}
  <RunDialog bind:open={runOpen} workflowId={running.id} name={running.name} inputs={running.definition.inputs} definition={running.definition} onStarted={() => void refresh()} />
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
