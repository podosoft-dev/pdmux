<script lang="ts">
  import AtSignIcon from "@lucide/svelte/icons/at-sign";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import LogOutIcon from "@lucide/svelte/icons/log-out";
  import ShieldMinusIcon from "@lucide/svelte/icons/shield-minus";
  import ShieldUserIcon from "@lucide/svelte/icons/shield-user";
  import TypeIcon from "@lucide/svelte/icons/type";
  import UserRoundIcon from "@lucide/svelte/icons/user-round";
  import UserRoundMinusIcon from "@lucide/svelte/icons/user-round-minus";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { page } from "$app/state";
  import { api } from "#lib/api.js";
  import DataTable, { type DataTableColumn, type SortState, DEFAULT_PAGE_SIZE } from "#lib/components/data-table.svelte";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import RowDetails from "#lib/components/row-details.svelte";
  import SelectName from "#lib/components/select-name.svelte";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { getI18n, fmt } from "#lib/i18n/index.js";
  import {
    TEAM_CANDIDATE_LIMIT,
    addTeamMember,
    findTeamCandidates,
    listTeamMembers,
    removeTeamMember,
    setTeamManager,
    teamErrorMessage,
    type TeamAccess,
    type TeamCandidate,
    type TeamMember,
  } from "#lib/teams.js";
  import { cn } from "#lib/utils.js";

  /** A team's members. People who manage the team add and remove members here,
   *  organization managers choose the team's managers, and anyone in the team
   *  can leave it. The API decides; the flags only hide what it would refuse. */
  let {
    team,
    perPage = DEFAULT_PAGE_SIZE,
    onleave,
  }: {
    team: TeamAccess;
    perPage?: number;
    /** Called after the signed-in user left the team. */
    onleave?: () => void | Promise<void>;
  } = $props();

  const i18n = getI18n();
  const currentUserId = $derived((page.data.user as { id: string } | null | undefined)?.id);

  let members = $state<TeamMember[]>([]);
  let loaded = $state(false);
  let sort = $state<SortState | null>({ key: "name", dir: "asc" });
  let listPage = $state(1);
  let busy = $state(false);
  let leaveOpen = $state(false);

  let candidates = $state<TeamCandidate[]>([]);
  let candidatesLoaded = $state(false);
  // The list holds the first people only; a search finds the rest.
  let searchable = $state(false);
  let search = $state("");
  let picked = $state("");

  const nameOf = (person: { name: string; email: string }): string => person.name || person.email;
  const pickLabel = $derived.by((): string => {
    const person = candidates.find((candidate) => candidate.userId === picked);
    if (person) return nameOf(person);
    if (candidatesLoaded && candidates.length === 0) return searchable ? i18n.t.teams.noMatch : i18n.t.teams.noCandidates;
    return i18n.t.organizations.pickMember;
  });

  const columns = $derived<DataTableColumn<TeamMember>[]>([
    { key: "name", label: i18n.t.organizations.name, icon: TypeIcon, sortable: true, value: nameOf },
    { key: "email", label: i18n.t.organizations.email, icon: AtSignIcon, sortable: true, hideBelow: "md" },
    { key: "manager", label: i18n.t.teams.role, icon: ShieldUserIcon, sortable: true, value: (member) => (member.manager ? 0 : 1) },
    { key: "actions", label: "", class: "w-10" },
  ]);

  const failed = (error: unknown): void =>
    void toast.error(teamErrorMessage(i18n.t.teams.errors, error, i18n.t.organizations.actionFailed));

  async function loadMembers(): Promise<void> {
    try {
      members = await listTeamMembers(api, team);
    } catch (error) {
      failed(error);
    } finally {
      loaded = true;
    }
  }

  async function loadCandidates(): Promise<void> {
    if (!team.canManageMembers) return;
    try {
      candidates = await findTeamCandidates(api, team.id, search);
      if (candidates.length === TEAM_CANDIDATE_LIMIT) searchable = true;
      if (!candidates.some((candidate) => candidate.userId === picked)) picked = "";
      candidatesLoaded = true;
    } catch (error) {
      failed(error);
    }
  }

  $effect(() => {
    void team.id;
    untrack(() => void Promise.all([loadMembers(), loadCandidates()]));
  });

  function findCandidates(event: SubmitEvent): void {
    event.preventDefault();
    void loadCandidates();
  }

  /** Runs one change and says how it went. Reload afterwards: a refusal means the list is out of date. */
  async function change(action: () => Promise<unknown>, message: string): Promise<boolean> {
    busy = true;
    try {
      await action();
      toast.success(message);
      return true;
    } catch (error) {
      failed(error);
      return false;
    } finally {
      busy = false;
    }
  }
  const reload = (): Promise<unknown> => Promise.all([loadMembers(), loadCandidates()]);

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const userId = picked;
    if (!userId) return;
    await change(() => addTeamMember(api, team.id, userId), i18n.t.organizations.memberAdded);
    await reload();
  }

  async function remove(member: TeamMember): Promise<void> {
    await change(() => removeTeamMember(api, team.id, member.userId), i18n.t.organizations.memberRemoved);
    await reload();
  }

  async function setManager(member: TeamMember, manager: boolean): Promise<void> {
    await change(
      () => setTeamManager(api, team.id, member.userId, manager),
      fmt(manager ? i18n.t.teams.managerAdded : i18n.t.teams.managerRemoved, { name: nameOf(member) }),
    );
    await loadMembers();
  }

  async function leave(): Promise<void> {
    const userId = currentUserId;
    if (!userId) return;
    const left = await change(() => removeTeamMember(api, team.id, userId), fmt(i18n.t.teams.left, { team: team.name }));
    leaveOpen = false;
    if (left && onleave) await onleave();
    else await reload();
  }

  const isSelf = (member: TeamMember): boolean => member.userId === currentUserId;
  const canRemove = (member: TeamMember): boolean =>
    !isSelf(member) && team.canManageMembers && (!member.manager || team.canManageManagers);
</script>

{#if team.canManageMembers}
  <!-- ⚠ `min-w-0`: in a dialog (a grid) this is a grid item, and a long name would widen the dialog past the screen. -->
  <div class="flex min-w-0 flex-col gap-3">
    {#if searchable}
      <form class="flex flex-col gap-2 sm:flex-row sm:items-end" onsubmit={findCandidates}>
        <div class="flex flex-1 flex-col gap-1">
          <Label for="team-member-search">{i18n.t.teams.findMember}</Label>
          <Input id="team-member-search" type="search" bind:value={search} />
        </div>
        <Button type="submit" variant="outline">{i18n.t.teams.find}</Button>
      </form>
    {/if}
    <form class="flex flex-col gap-2 sm:flex-row sm:items-end" onsubmit={add}>
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <Label for="team-member-pick">{i18n.t.organizations.pickMember}</Label>
        <Select.Root type="single" bind:value={picked} disabled={candidates.length === 0}>
          <Select.Trigger id="team-member-pick" class="min-w-0 w-full" title={pickLabel}><SelectName text={pickLabel} /></Select.Trigger>
          <Select.Content class={SELECT_NAME_CONTENT}>
            {#each candidates as candidate (candidate.userId)}
              <Select.Item value={candidate.userId} label={nameOf(candidate)}>
                <PopupIcon icon={UserRoundIcon} />
                <!-- ⚠ The item makes its last span a flex row, so the text sits in one inner column:
                     the name above the address, each wrapping at spaces and breaking inside a word
                     only when it alone is wider than the list. -->
                <span class="min-w-0 flex-1">
                  <span class="flex min-w-0 flex-1 flex-col whitespace-normal">
                    <span class="min-w-0 wrap-anywhere" data-select-name="item">{nameOf(candidate)}</span>
                    {#if candidate.name}<span class="text-muted-foreground min-w-0 text-xs wrap-anywhere" data-select-email="item">{candidate.email}</span>{/if}
                  </span>
                </span>
              </Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <Button type="submit" disabled={busy || !picked}>{i18n.t.organizations.addTeamMember}</Button>
    </form>
  </div>
{/if}

<DataTable
  {columns}
  rows={members}
  getKey={(member) => member.id}
  bind:sort
  bind:page={listPage}
  {perPage}
  ariaLabel={fmt(i18n.t.organizations.teamMembers, { team: team.name })}
  label={fmt(i18n.t.organizations.teamMembersTotal, { count: members.length })}
  empty={loaded ? i18n.t.organizations.teamMembersEmpty : "…"}
>
  {#snippet row(member, { cellClass })}
    <Table.Cell class="font-medium">
      {nameOf(member)}
      {#if isSelf(member)}<span class="text-muted-foreground font-normal">({i18n.t.teams.you})</span>{/if}
    </Table.Cell>
    <Table.Cell class={cn(cellClass("email"), "text-muted-foreground")}>{member.email}</Table.Cell>
    <Table.Cell>
      {#if member.manager}<StatusChip icon={ShieldUserIcon}>{i18n.t.teams.manager}</StatusChip>
      {:else}<span class="text-muted-foreground">{i18n.t.teams.member}</span>{/if}
    </Table.Cell>
    <Table.Cell class="text-right">
      {#if isSelf(member) || canRemove(member) || team.canManageManagers}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="ghost" size="icon" disabled={busy} aria-label={fmt(i18n.t.teams.actionsFor, { name: nameOf(member) })}>
                <EllipsisIcon class="size-4" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-auto">
            {#if team.canManageManagers}
              {#if member.manager}
                <DropdownMenu.Item onSelect={() => setManager(member, false)}>
                  <PopupIcon icon={ShieldMinusIcon} /> {i18n.t.teams.dismissManager}
                </DropdownMenu.Item>
              {:else}
                <DropdownMenu.Item onSelect={() => setManager(member, true)}>
                  <PopupIcon icon={ShieldUserIcon} /> {i18n.t.teams.makeManager}
                </DropdownMenu.Item>
              {/if}
            {/if}
            {#if isSelf(member)}
              <DropdownMenu.Item onSelect={() => (leaveOpen = true)}><PopupIcon icon={LogOutIcon} /> {i18n.t.teams.leave}</DropdownMenu.Item>
            {:else if canRemove(member)}
              <DropdownMenu.Item onSelect={() => remove(member)}>
                <PopupIcon icon={UserRoundMinusIcon} /> {i18n.t.organizations.remove}
              </DropdownMenu.Item>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
    </Table.Cell>
  {/snippet}
  {#snippet details(member)}
    <RowDetails items={[{ label: i18n.t.organizations.email, value: member.email, text: true }]} />
  {/snippet}
</DataTable>

<Dialog.Root bind:open={leaveOpen}>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={LogOutIcon} /> {fmt(i18n.t.teams.leaveTitle, { team: team.name })}</Dialog.Title>
      <Dialog.Description>{i18n.t.teams.leaveDesc}</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button type="button" variant="outline" onclick={() => (leaveOpen = false)}>{i18n.t.organizations.cancel}</Button>
      <Button type="button" variant="destructive" disabled={busy} onclick={leave}>{i18n.t.teams.leave}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
