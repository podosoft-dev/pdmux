<script lang="ts">
  /**
   * Every session on every host, as a table: where it runs, what runs in it, what it is doing
   * and for how long. The session's name opens it on the terminal grid (`revealSession`); the
   * managed `DataTable` has no row-click, so the one control per row is that name.
   */
  import AppWindowIcon from "@lucide/svelte/icons/app-window";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import type { RelativeAge, TerminalSlot } from "@pdmux/core";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { ManagedSession, SessionStatusFilter } from "../session-manager";
  import { TERMINALS_PATH } from "../shell-paths";
  import SessionStatus from "./session-status.svelte";

  let { sessions, status = $bindable(""), onOpen }: { sessions: ManagedSession[]; status?: SessionStatusFilter; onOpen: (slot: TerminalSlot) => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.terminals);
  const filters = $derived([
    { value: "all", label: i18n.t.sessionManager.statusFilter.all },
    { value: "attention", label: i18n.t.sessionManager.statusFilter.attention },
    { value: "working", label: i18n.t.sessionManager.statusFilter.working },
    { value: "free", label: i18n.t.sessionManager.statusFilter.free },
  ]);

  function age(value: RelativeAge | undefined): string {
    if (!value?.known) return "—";
    if (value.unit === "now") return copy.justNow;
    return fmt(value.unit === "hour" ? i18n.t.pdmux.pane.activity.hours : i18n.t.pdmux.pane.activity.minutes, { n: value.value });
  }

  const columns = $derived<DataTableColumn<ManagedSession>[]>([
    { key: "session", icon: SquareTerminalIcon, label: copy.session, sortable: true, value: (row) => row.name },
    { key: "host", icon: ServerIcon, label: copy.host, sortable: true, value: (row) => row.hostName, hideBelow: "sm" },
    { key: "program", icon: AppWindowIcon, label: copy.program, sortable: true, value: (row) => row.activity?.program ?? "", hideBelow: "md" },
    { key: "status", icon: CircleDotIcon, label: copy.status, sortable: true, value: (row) => row.statusRank },
    { key: "since", icon: ClockIcon, label: copy.since, sortable: true, value: (row) => (row.activity?.age.known ? row.activity.age.ageMs : null), class: "w-16 text-right", hideBelow: "sm" },
  ]);
</script>

<Card.Root class="gap-3" data-testid="overview-terminals">
  <Card.Header>
    <Card.Title class="flex items-center gap-2 text-sm font-medium"><SquareTerminalIcon class="size-4" aria-hidden="true" />{copy.title}</Card.Title>
    <Card.Description>{copy.caption}</Card.Description>
    <Card.Action><Button href={TERMINALS_PATH} variant="ghost" size="sm" class="h-7 pointer-coarse:h-11">{copy.viewAll}</Button></Card.Action>
  </Card.Header>
  <Card.Content class="flex flex-col gap-3">
    <ToggleGroup.Root
      type="single"
      variant="outline"
      size="sm"
      value={status || "all"}
      onValueChange={(next) => (status = (!next || next === "all" ? "" : next) as SessionStatusFilter)}
      aria-label={copy.filter}
      class="flex-wrap justify-start"
      data-testid="overview-terminals-filter"
    >
      {#each filters as filter (filter.value)}
        <ToggleGroup.Item value={filter.value} class="px-2.5 text-xs pointer-coarse:h-11" data-testid={`overview-terminals-filter-${filter.value}`}>{filter.label}</ToggleGroup.Item>
      {/each}
    </ToggleGroup.Root>
    <DataTable {columns} rows={sessions} getKey={(row) => row.key} perPage={8} ariaLabel={copy.title} empty={status ? copy.emptyFiltered : copy.empty}>
      {#snippet row(session, { cellClass })}
        <Table.Cell class={cellClass("session")}>
          <Button
            variant="link"
            class="text-foreground h-auto min-h-7 max-w-48 justify-start truncate p-0 text-sm font-medium pointer-coarse:min-h-11"
            aria-label={fmt(copy.open, { session: session.name, host: session.hostName })}
            title={fmt(copy.open, { session: session.name, host: session.hostName })}
            disabled={!session.online}
            onclick={() => onOpen(session.slot)}
            data-testid="overview-session-open"
          >
            <span class="truncate">{session.name}</span>
          </Button>
          <span class="text-muted-foreground block truncate text-xs sm:hidden">{session.hostName}</span>
        </Table.Cell>
        <Table.Cell class="text-muted-foreground {cellClass('host')}">{session.hostName}</Table.Cell>
        <Table.Cell class="text-muted-foreground {cellClass('program')}">{session.activity?.program ?? (session.activity?.tone === "free" ? copy.shell : "—")}</Table.Cell>
        <Table.Cell class={cellClass("status")}><SessionStatus tone={session.activity?.tone ?? null} /></Table.Cell>
        <Table.Cell class="text-muted-foreground text-right tabular-nums {cellClass('since')}">{age(session.activity?.age)}</Table.Cell>
      {/snippet}
    </DataTable>
  </Card.Content>
</Card.Root>
