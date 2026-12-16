<script lang="ts">
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import TypeIcon from "@lucide/svelte/icons/type";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Pencil, Users } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DataTable, { type DataTableColumn, type SortState } from "#lib/components/data-table.svelte";
  import TeamMembers from "#lib/components/team-members.svelte";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import { getI18n, fmt, formatDateTime } from "#lib/i18n/index.js";
  import { listTeams, type TeamView } from "#lib/teams.js";

  /** Team management for one organization: list, create, rename, and delete
   *  teams, manage their members, and choose their managers. Render it only
   *  while the `teams` capability is on. */
  let {
    open = $bindable(false),
    organization,
  }: { open?: boolean; organization: { id: string; name: string } | null } = $props();

  const i18n = getI18n();
  const PER_PAGE = 8;

  type Team = { id: string; name: string; organizationId: string; createdAt: string | Date };

  let teams = $state<Team[]>([]);
  // What the signed-in user may do in each team.
  let access = $state<TeamView[]>([]);
  let teamSort = $state<SortState | null>({ key: "name", dir: "asc" });
  let teamPage = $state(1);
  let newTeamName = $state("");
  let busy = $state(false);

  // The team whose members are shown; null shows the team list.
  let current = $state<Team | null>(null);
  const currentAccess = $derived.by(() => {
    const team = current;
    if (!team) return null;
    const view = access.find(({ id }) => id === team.id);
    return { ...team, canManageMembers: view?.canManageMembers ?? false, canManageManagers: view?.canManageManagers ?? false };
  });

  let renameOpen = $state(false);
  let renameTarget = $state<Team | null>(null);
  let renameValue = $state("");

  const teamColumns = $derived<DataTableColumn<Team>[]>([
    { key: "name", label: i18n.t.organizations.teamName, icon: TypeIcon, sortable: true },
    { key: "createdAt", label: i18n.t.organizations.created, icon: CalendarIcon, sortable: true, hideBelow: "sm" },
    { key: "actions", label: "", class: "w-10" },
  ]);

  const failed = (message?: string): void => void toast.error(message ?? i18n.t.organizations.actionFailed);

  async function loadTeams(organizationId: string): Promise<void> {
    const [{ data, error }, views] = await Promise.all([
      api.auth.organization.listTeams({ query: { organizationId } }),
      listTeams(api).catch(() => []),
    ]);
    if (error) return failed(error.message);
    teams = (data ?? []) as Team[];
    access = views;
  }

  $effect(() => {
    const id = open ? organization?.id : undefined;
    if (!id) return;
    untrack(() => {
      current = null;
      teams = [];
      newTeamName = "";
      void loadTeams(id);
    });
  });

  async function createTeam(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!organization) return;
    busy = true;
    const { error } = await api.auth.organization.createTeam({ name: newTeamName.trim(), organizationId: organization.id });
    busy = false;
    if (error) return failed(error.message);
    toast.success(i18n.t.organizations.teamCreated);
    newTeamName = "";
    await loadTeams(organization.id);
  }

  function startRename(team: Team): void {
    renameTarget = team;
    renameValue = team.name;
    renameOpen = true;
  }
  async function saveRename(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!renameTarget) return;
    busy = true;
    const { error } = await api.auth.organization.updateTeam({
      teamId: renameTarget.id,
      data: { name: renameValue.trim(), organizationId: renameTarget.organizationId },
    });
    busy = false;
    if (error) return failed(error.message);
    toast.success(i18n.t.organizations.teamRenamed);
    renameOpen = false;
    await loadTeams(renameTarget.organizationId);
  }

  async function deleteTeam(team: Team): Promise<void> {
    busy = true;
    const { error } = await api.auth.organization.removeTeam({ teamId: team.id, organizationId: team.organizationId });
    busy = false;
    if (error) return failed(error.message);
    toast.success(i18n.t.organizations.teamDeleted);
    await loadTeams(team.organizationId);
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={Users} /> {organization?.name} ({i18n.t.organizations.teams})</Dialog.Title>
      <Dialog.Description>{i18n.t.organizations.teamsDesc}</Dialog.Description>
    </Dialog.Header>

    {#if currentAccess}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm font-medium">{fmt(i18n.t.organizations.teamMembers, { team: currentAccess.name })}</p>
        <Button variant="outline" size="sm" onclick={() => (current = null)}>{i18n.t.organizations.backToTeams}</Button>
      </div>
      <TeamMembers team={currentAccess} perPage={PER_PAGE} />
    {:else}
      <form class="flex flex-col gap-2 sm:flex-row sm:items-end" onsubmit={createTeam}>
        <div class="flex flex-1 flex-col gap-1">
          <Label for="team-name">{i18n.t.organizations.teamName}</Label>
          <Input id="team-name" bind:value={newTeamName} required />
        </div>
        <Button type="submit" disabled={busy || !newTeamName.trim()}>{i18n.t.organizations.createTeam}</Button>
      </form>
      <DataTable
        columns={teamColumns}
        rows={teams}
        getKey={(t) => t.id}
        bind:sort={teamSort}
        bind:page={teamPage}
        perPage={PER_PAGE}
        label={fmt(i18n.t.organizations.teamsTotal, { count: teams.length })}
        empty={i18n.t.organizations.teamsEmpty}
      >
        {#snippet row(team, ctx)}
          <Table.Cell class="font-medium">{team.name}</Table.Cell>
          <Table.Cell class={ctx.cellClass("createdAt")}><span class="text-muted-foreground">{formatDateTime(team.createdAt)}</span></Table.Cell>
          <Table.Cell class="flex justify-end gap-1">
            <Button variant="ghost" size="sm" onclick={() => (current = team)}>{i18n.t.organizations.members}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onclick={() => startRename(team)}>{i18n.t.organizations.rename}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onclick={() => deleteTeam(team)}>{i18n.t.organizations.delete}</Button>
          </Table.Cell>
        {/snippet}
      </DataTable>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={renameOpen}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={Pencil} /> {i18n.t.organizations.renameTeam}</Dialog.Title>
    </Dialog.Header>
    <form class="flex flex-col gap-3" onsubmit={saveRename}>
      <div class="flex flex-col gap-1">
        <Label for="team-rename">{i18n.t.organizations.teamName}</Label>
        <Input id="team-rename" bind:value={renameValue} required />
      </div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (renameOpen = false)}>{i18n.t.organizations.cancel}</Button>
        <Button type="submit" disabled={busy || !renameValue.trim()}>{i18n.t.organizations.save}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
