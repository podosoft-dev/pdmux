<script lang="ts">
  import PageHeader from "#lib/components/page-header.svelte";
  import RowDetails from "#lib/components/row-details.svelte";
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import TargetIcon from "@lucide/svelte/icons/target";
  import UserIcon from "@lucide/svelte/icons/user";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import { onMount } from "svelte";
  import { auditActionLabel } from "#lib/admin/audit-actions.js";
  import { auditKeyName } from "#lib/audit-key.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import DataTable, { type DataTableColumn, type SortState, DEFAULT_PAGE_SIZE } from "#lib/components/data-table.svelte";
  import TableToolbar, { type ToolbarFilter, type ToolbarSearchField } from "#lib/components/table-toolbar.svelte";
  import { toast } from "svelte-sonner";
  import { getI18n, fmt, formatDateTime } from "#lib/i18n/index.js";
  import {
    cursorForPage,
    emptyTrail,
    fetchAuditActions,
    fetchAuditLogPage,
    recordPage,
    trailCount,
    type AuditLogEntry,
    type AuditLogFilters,
    type AuditLogOrder,
  } from "#lib/audit-log.js";

  const i18n = getI18n();
  const PAGE_SIZE = DEFAULT_PAGE_SIZE;

  let entries = $state<AuditLogEntry[]>([]);
  let actions = $state<string[]>([]);
  let page = $state(1);
  let shownPage = $state(1);
  let trail = $state(emptyTrail());
  let sort = $state<SortState | null>({ key: "createdAt", dir: "desc" });
  let search = $state("");
  let searchField = $state("actor");
  let filterValues = $state<Record<string, string>>({ action: "" });
  let applied = $state<AuditLogFilters>({ action: "", actor: "", target: "" });
  let trailOrder: AuditLogOrder = "desc";
  let latestRequest = 0;

  // The server pages by time with a cursor, so time is the only sortable column.
  const columns = $derived<DataTableColumn<AuditLogEntry>[]>([
    { key: "createdAt", label: i18n.t.audit.when, icon: CalendarIcon, sortable: true, class: "whitespace-nowrap" },
    { key: "actor", label: i18n.t.audit.actor, icon: UserIcon, hideBelow: "sm" },
    { key: "action", label: i18n.t.audit.action, icon: ZapIcon },
    { key: "target", label: i18n.t.audit.target, icon: TargetIcon, hideBelow: "md" },
    { key: "ip", label: i18n.t.audit.ip, icon: GlobeIcon, hideBelow: "md" },
  ]);

  const actionLabel = (code: string): string => auditActionLabel(code, i18n.t.auditActions);
  const actionOptions = $derived([...new Set([...actions, ...(applied.action ? [applied.action] : [])])].sort());
  const filters = $derived<ToolbarFilter[]>([
    {
      key: "action",
      label: i18n.t.audit.action,
      options: [{ value: "", label: i18n.t.toolbar.all }, ...actionOptions.map((a) => ({ value: a, label: actionLabel(a) }))],
    },
  ]);

  const searchFields = $derived<ToolbarSearchField[]>([
    { value: "actor", label: i18n.t.audit.actor },
    { value: "target", label: i18n.t.audit.target },
  ]);

  const count = $derived(trailCount(trail, PAGE_SIZE));
  const first = $derived((shownPage - 1) * PAGE_SIZE + 1);
  const label = $derived(
    trail.end || entries.length === 0
      ? fmt(i18n.t.audit.total, { count })
      : fmt(i18n.t.audit.range, { from: first, to: first + entries.length - 1 }),
  );

  function currentOrder(): AuditLogOrder {
    return sort?.dir === "asc" ? "asc" : "desc";
  }

  async function load(target: number): Promise<void> {
    const cursor = cursorForPage(trail, target);
    if (cursor === undefined) {
      page = shownPage;
      return;
    }
    const request = ++latestRequest;
    try {
      const result = await fetchAuditLogPage(fetch, applied, trailOrder, cursor, PAGE_SIZE);
      if (request !== latestRequest) return;
      entries = result.entries;
      page = target;
      shownPage = target;
      trail = recordPage(trail, target, result.entries.length, result.nextCursor);
    } catch {
      if (request !== latestRequest) return;
      page = shownPage;
      toast.error(i18n.t.audit.loadFailed);
    }
  }

  function restart(): void {
    trailOrder = currentOrder();
    trail = emptyTrail();
    void load(1);
  }

  function applySearch(): void {
    const value = search.trim();
    applied = {
      action: filterValues.action ?? "",
      actor: searchField === "actor" ? value : "",
      target: searchField === "target" ? value : "",
    };
    restart();
  }

  function onTableChange(state: { page: number }): void {
    if (currentOrder() !== trailOrder) restart();
    else void load(state.page);
  }

  onMount(() => {
    restart();
    void fetchAuditActions(fetch).then((codes) => { actions = codes; }, () => undefined);
  });
</script>

<div class="flex flex-col gap-4">
  <PageHeader title={i18n.t.audit.title} />

  <TableToolbar
    {filters}
    bind:filterValues
    {searchFields}
    bind:searchField
    bind:search
    searchPlaceholder={searchField === "target" ? i18n.t.audit.targetHint : i18n.t.audit.actorHint}
    filterHeading={i18n.t.toolbar.filter}
    searchHeading={i18n.t.toolbar.search}
    searchButton={i18n.t.toolbar.searchButton}
    onSearch={applySearch}
  />

  <DataTable
    {columns}
    rows={entries}
    getKey={(e) => e.id}
    empty={i18n.t.audit.empty}
    ariaLabel={i18n.t.audit.title}
    bind:sort
    manualSort
    bind:page
    perPage={PAGE_SIZE}
    total={count}
    manualPagination
    {label}
    onChange={onTableChange}
  >
    {#snippet row(e)}
      <!-- A phone has room for the short form only; either form stays on one line (the
           span's nowrap: the row lets its cells wrap below md). -->
      <Table.Cell class="text-muted-foreground whitespace-nowrap">
        <span class="whitespace-nowrap md:hidden">{formatDateTime(e.createdAt, { short: true })}</span>
        <span class="max-md:hidden">{formatDateTime(e.createdAt)}</span>
      </Table.Cell>
      <Table.Cell>
        {#if e.actorName || e.actorEmail}
          <div class="font-medium">{e.actorName ?? e.actorEmail}</div>
          {#if e.actorName && e.actorEmail}<div class="text-muted-foreground text-xs">{e.actorEmail}</div>{/if}
        {:else}
          <span class="text-muted-foreground">—</span>
        {/if}
        {#if auditKeyName(e)}
          <div data-testid="audit-key" class="text-muted-foreground max-w-56 text-xs wrap-anywhere whitespace-normal">{fmt(i18n.t.auditKey.by, { name: auditKeyName(e) ?? "" })}</div>
        {/if}
      </Table.Cell>
      <Table.Cell>
        <!-- The translated name first; the code stays as quiet text so it can
             still be matched against logs and the API. -->
        <div class="flex flex-col" title={e.action}>
          <span>{actionLabel(e.action)}</span>
          {#if actionLabel(e.action) !== e.action}
            <span data-testid="audit-action-code" class="text-muted-foreground font-mono text-2xs">{e.action}</span>
          {/if}
        </div>
      </Table.Cell>
      <Table.Cell class="max-w-xs truncate">{e.targetLabel ?? "—"}</Table.Cell>
      <Table.Cell class="text-muted-foreground">{e.ip ?? "—"}</Table.Cell>
    {/snippet}
    {#snippet details(e)}
      <!-- The columns a phone hides, repeated below the row. A name is free text. -->
      <RowDetails items={[
        { label: i18n.t.audit.actor, value: e.actorName ?? e.actorEmail ?? "—", text: true, class: "sm:hidden" },
        ...(auditKeyName(e) ? [{ label: i18n.t.auditKey.label, value: auditKeyName(e) ?? "", text: true, class: "sm:hidden" }] : []),
        { label: i18n.t.audit.target, value: e.targetLabel ?? "—", text: true },
        { label: i18n.t.audit.ip, value: e.ip ?? "—" },
      ]} />
    {/snippet}
  </DataTable>
</div>
