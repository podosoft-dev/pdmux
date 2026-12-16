<script lang="ts">
  import Building2Icon from "@lucide/svelte/icons/building-2";
  import HashIcon from "@lucide/svelte/icons/hash";
  import ShieldUserIcon from "@lucide/svelte/icons/shield-user";
  import TypeIcon from "@lucide/svelte/icons/type";
  import DataTable, { type DataTableColumn, type SortState, DEFAULT_PAGE_SIZE } from "#lib/components/data-table.svelte";
  import PageHeader from "#lib/components/page-header.svelte";
  import RowDetails from "#lib/components/row-details.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { getI18n, fmt } from "#lib/i18n/index.js";
  import type { TeamView } from "#lib/teams.js";
  import { cn } from "#lib/utils.js";

  /** The teams the signed-in user is in or may manage. */
  let { data }: { data: { teams: TeamView[] } } = $props();

  const i18n = getI18n();
  let sort = $state<SortState | null>({ key: "organizationName", dir: "asc" });
  let listPage = $state(1);

  const role = (team: TeamView): string =>
    team.manager ? i18n.t.teams.manager : team.member ? i18n.t.teams.member : i18n.t.teams.notInTeam;

  const columns = $derived<DataTableColumn<TeamView>[]>([
    { key: "name", label: i18n.t.teams.team, icon: TypeIcon, sortable: true },
    { key: "organizationName", label: i18n.t.teams.organization, icon: Building2Icon, sortable: true, hideBelow: "md" },
    { key: "memberCount", label: i18n.t.teams.members, icon: HashIcon, sortable: true, hideBelow: "md" },
    { key: "role", label: i18n.t.teams.yourRole, icon: ShieldUserIcon, sortable: true, value: role },
  ]);
</script>

<PageHeader title={i18n.t.teams.title} description={i18n.t.teams.subtitle} />

<DataTable
  {columns}
  rows={data.teams}
  getKey={(team) => team.id}
  bind:sort
  bind:page={listPage}
  perPage={DEFAULT_PAGE_SIZE}
  ariaLabel={i18n.t.teams.title}
  label={fmt(i18n.t.teams.total, { count: data.teams.length })}
  empty={i18n.t.teams.empty}
>
  {#snippet row(team, { cellClass })}
    <Table.Cell class="font-medium">
      <Button href={`/teams/${encodeURIComponent(team.id)}`} variant="link" class="text-foreground h-auto p-0 text-left whitespace-normal">
        {team.name}
      </Button>
    </Table.Cell>
    <Table.Cell class={cn(cellClass("organizationName"), "text-muted-foreground")}>{team.organizationName}</Table.Cell>
    <Table.Cell class={cn(cellClass("memberCount"), "text-muted-foreground")}>{team.memberCount}</Table.Cell>
    <Table.Cell>
      {#if team.manager}<StatusChip icon={ShieldUserIcon}>{role(team)}</StatusChip>
      {:else}<span class="text-muted-foreground">{role(team)}</span>{/if}
    </Table.Cell>
  {/snippet}
  {#snippet details(team)}
    <RowDetails
      items={[
        { label: i18n.t.teams.organization, value: team.organizationName, text: true },
        { label: i18n.t.teams.members, value: String(team.memberCount) },
      ]}
    />
  {/snippet}
</DataTable>
