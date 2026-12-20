<script lang="ts">
  /**
   * The Sharing tab of a team (`/teams/[id]?tab=sharing`): what is shared with the team, and my own
   * resources with the level I share each at.
   *
   * ⚠ THE LEVEL IS CHOSEN IN THE TABLE. No popup holds a table and nothing opens over a popup
   * (design contract §6 rule 4): the picker is a menu in the row, and the only popup is the confirm
   * that Operate and Stop sharing ask first.
   *
   * ⚠ OPERATE IS CONFIRMED EVERY TIME. Typing into a session is that OS account's shell, so choosing
   * Operate for a host or a session asks first, however often it was confirmed before, and only the
   * confirm sends `confirmOperate: true`. Cancel saves nothing; the picker shows the saved level again.
   *
   * A team manager may stop anybody's share here, and changes no level: only my own resources have a
   * picker, and the API refuses the rest (`SHARE_OWNER_ONLY`).
   */
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import ServerIcon from "@lucide/svelte/icons/server";
  import TagIcon from "@lucide/svelte/icons/tag";
  import ShieldIcon from "@lucide/svelte/icons/shield";
  import UserIcon from "@lucide/svelte/icons/user";
  import Share2Icon from "@lucide/svelte/icons/share-2";
  import FolderIcon from "@lucide/svelte/icons/folder-open";
  import LinkOffIcon from "@lucide/svelte/icons/unlink";
  import { api } from "#lib/api.js";
  import { hostsApi } from "#lib/dashboard/api.js";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import type { TeamView } from "#lib/teams.js";
  import type { SharedSession } from "@pdmux/protocol/shares";
  import {
    canRevoke,
    currentChoice,
    levelChoices,
    myResourceRows,
    nativeSessions,
    needsConfirmation,
    sessionNames,
    shareResourceText,
    shareErrorKey,
    shareRequest,
    type MyResourceRow,
    type NativeSession,
    type ShareChoice,
    type ShareRequest,
    type ShareView,
    type ShareableResources,
  } from "./shares.js";

  let { team, userId }: { team: Pick<TeamView, "id" | "name">; userId: string } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.teamShares);

  let loading = $state(true);
  let failed = $state(false);
  let shared = $state<ShareView[]>([]);
  let canManage = $state(false);
  let mine = $state<ShareView[]>([]);
  let resources = $state<ShareableResources>({ hosts: [], workflows: [] });
  /** Rows whose picker is mid-save, so a second choice waits for the first answer. */
  let saving = $state<string | null>(null);
  /** Bumped to redraw the pickers with the saved levels after a cancel or a refusal. */
  let resets = $state(0);

  /** The Operate confirm: the row and the level waiting for the person's answer. */
  let operate = $state<{ row: MyResourceRow; choice: ShareChoice } | null>(null);
  let operateOpen = $state(false);
  let operateBusy = $state(false);
  let operateFailure = $state("");

  let revoking = $state<ShareView | null>(null);
  let revokeOpen = $state(false);
  let revokeBusy = $state(false);
  let revokeFailure = $state("");

  /** My native sessions running now, from the host list: a session is shared on its own from here. */
  let running = $state<NativeSession[]>([]);
  /** The names of the sessions I can see (`sessionNames`): a shared session is shown by its name, not its id. */
  let names = $state<Map<string, string>>(new Map());
  const rows = $derived(myResourceRows(resources, mine, team.id, running));

  async function load(): Promise<void> {
    failed = false;
    try {
      const teamId = encodeURIComponent(team.id);
      const [ofTeam, ofMine, mineResources] = await Promise.all([
        api.get<{ shares: ShareView[]; canManage: boolean }>(`/shares?teamId=${teamId}`),
        api.get<{ shares: ShareView[] }>("/shares/mine"),
        api.get<ShareableResources>("/shares/resources"),
      ]);
      // The sessions are a list of their own: without it the hosts and workflows are still shared from here.
      const [listed, sharedToMe] = await Promise.all([
        hostsApi.list().catch(() => []),
        api.get<{ sessions: SharedSession[] }>("/shares/sessions").then((answer) => answer.sessions, () => []),
      ]);
      running = nativeSessions(listed, mineResources);
      names = sessionNames(listed, sharedToMe);
      shared = ofTeam.shares;
      canManage = ofTeam.canManage;
      mine = ofMine.shares;
      resources = mineResources;
    } catch {
      failed = true;
    }
    loading = false;
  }

  $effect(() => {
    void team.id;
    untrack(() => {
      loading = true;
      void load();
    });
  });

  const typeLabel = (row: Pick<ShareView, "resourceType">): string => copy.types[row.resourceType];
  const levelLabel = (choice: ShareChoice): string => copy.levels[choice];
  const sessionFallback = (id: string): string => fmt(copy.list.session, { id });
  const resourceText = (share: Pick<ShareView, "resourceType" | "hostId" | "sessionKey" | "label">): { name: string; detail: string | null } =>
    shareResourceText(share, names, sessionFallback);
  const resourceName = (share: ShareView): string => resourceText(share).name;
  /** One of my resources: a session by its name, with my host's name under it. */
  const myResourceText = (row: MyResourceRow): { name: string; detail: string | null } =>
    row.resourceType === "session"
      ? resourceText({ ...row, label: resources.hosts.find((host) => host.id === row.hostId)?.label ?? row.share?.label ?? null })
      : { name: row.name, detail: null };
  const errorText = (error: unknown): string => copy.errors[shareErrorKey(error)];

  async function send(request: ShareRequest): Promise<void> {
    if (request.method === "del") await api.del(request.path);
    else if (request.method === "patch") await api.patch(request.path, request.body);
    else await api.post(request.path, request.body);
  }

  async function choose(row: MyResourceRow, choice: ShareChoice): Promise<void> {
    if (saving || !shareRequest(row, team.id, choice)) return;
    if (needsConfirmation(row.resourceType, choice)) {
      operate = { row, choice };
      operateFailure = "";
      operateOpen = true;
      return;
    }
    saving = row.key;
    try {
      await send(shareRequest(row, team.id, choice)!);
      toast.success(choice === "none" ? copy.revoked : copy.saved);
      await load();
    } catch (error) {
      toast.error(errorText(error));
      resets += 1;
    } finally {
      saving = null;
    }
  }

  async function confirmOperate(): Promise<void> {
    if (!operate) return;
    const request = shareRequest(operate.row, team.id, operate.choice, true);
    if (!request) return;
    operateBusy = true;
    operateFailure = "";
    try {
      await send(request);
      operateOpen = false;
      toast.success(copy.saved);
      await load();
    } catch (error) {
      operateFailure = errorText(error);
    } finally {
      operateBusy = false;
    }
  }

  // Cancel, Escape or a press outside: nothing was saved, so the picker shows the saved level again.
  $effect(() => {
    if (operateOpen) return;
    untrack(() => {
      if (!operate) return;
      operate = null;
      resets += 1;
    });
  });

  function askRevoke(share: ShareView): void {
    revoking = share;
    revokeFailure = "";
    revokeOpen = true;
  }

  async function confirmRevoke(): Promise<void> {
    if (!revoking) return;
    revokeBusy = true;
    revokeFailure = "";
    try {
      await api.del(`/shares/${revoking.id}`);
      revokeOpen = false;
      toast.success(copy.revoked);
      await load();
    } catch (error) {
      revokeFailure = errorText(error);
    } finally {
      revokeBusy = false;
    }
  }

  const sharedColumns: DataTableColumn<ShareView>[] = $derived([
    { key: "resource", icon: ServerIcon, label: copy.columns.resource, sortable: true, value: resourceName },
    { key: "type", icon: TagIcon, label: copy.columns.type, sortable: true, hideBelow: "sm", value: typeLabel },
    { key: "level", icon: ShieldIcon, label: copy.columns.level, sortable: true, value: (row) => levelLabel(row.level) },
    { key: "sharedBy", icon: UserIcon, label: copy.columns.sharedBy, sortable: true, hideBelow: "md", value: (row) => row.grantedByName ?? "" },
    { key: "actions", label: "", class: "w-px" },
  ]);
  const mineColumns: DataTableColumn<MyResourceRow>[] = $derived([
    { key: "resource", icon: FolderIcon, label: copy.columns.resource, sortable: true, value: (row) => row.name },
    { key: "type", icon: TagIcon, label: copy.columns.type, sortable: true, hideBelow: "sm", value: typeLabel },
    { key: "level", icon: Share2Icon, label: copy.columns.level, sortable: true, value: (row) => levelLabel(currentChoice(row)) },
  ]);
</script>

{#snippet resourceCell(text: { name: string; detail: string | null })}
  <span class="block min-w-0 break-words font-medium">{text.name}</span>
  {#if text.detail}<span class="text-muted-foreground block break-words text-xs">{text.detail}</span>{/if}
{/snippet}

<div class="flex flex-col gap-8" data-testid="team-shares">
  {#if loading}
    <p class="text-muted-foreground text-sm" role="status" data-testid="team-shares-loading">{copy.loading}</p>
  {:else if failed}
    <div class="flex flex-wrap items-center gap-3" data-testid="team-shares-failed">
      <p class="text-status-danger text-sm" role="alert">{copy.loadFailed}</p>
      <Button variant="outline" size="sm" class="tap-target" onclick={() => { loading = true; void load(); }}>{copy.retry}</Button>
    </div>
  {:else}
    <section class="flex flex-col gap-3" data-testid="team-shares-team">
      <div class="flex min-w-0 items-center gap-1">
        <h2 class="flex min-w-0 items-center gap-2 text-base font-semibold"><LabelIcon icon={Share2Icon} size="section" />{copy.teamTitle}</h2>
        {#if canManage}<InfoHint label={copy.teamTitle} text={copy.managerNote} />{/if}
      </div>
      <DataTable
        columns={sharedColumns}
        rows={shared}
        getKey={(row) => row.id}
        empty={copy.emptyTeam}
        ariaLabel={copy.teamTitle}
        label={fmt(copy.sharedCount, { count: shared.length })}
      >
        {#snippet row(share, context)}
          <Table.Cell class={context.cellClass("resource")}>{@render resourceCell(resourceText(share))}</Table.Cell>
          <Table.Cell class={context.cellClass("type")}>{typeLabel(share)}</Table.Cell>
          <Table.Cell class={context.cellClass("level")} data-testid="team-share-level">{levelLabel(share.level)}</Table.Cell>
          <Table.Cell class={context.cellClass("sharedBy")}>{share.grantedByName ?? ""}</Table.Cell>
          <Table.Cell class={context.cellClass("actions")}>
            {#if canRevoke(share, userId, canManage)}
              <Button
                variant="ghost"
                size="sm"
                class="tap-target"
                aria-label={fmt(copy.revokeFor, { name: resourceName(share) })}
                onclick={() => askRevoke(share)}
                data-testid="team-share-revoke"
              >
                <LinkOffIcon class="size-4" /><span class="max-sm:sr-only">{copy.revoke}</span>
              </Button>
            {/if}
          </Table.Cell>
        {/snippet}
        {#snippet details(share)}
          <span class="text-muted-foreground text-xs">{typeLabel(share)}{share.grantedByName ? ` · ${share.grantedByName}` : ""}</span>
        {/snippet}
      </DataTable>
    </section>

    <section class="flex flex-col gap-3" data-testid="team-shares-mine">
      <div class="flex min-w-0 items-center gap-1">
        <h2 class="flex min-w-0 items-center gap-2 text-base font-semibold"><LabelIcon icon={FolderIcon} size="section" />{copy.mineTitle}</h2>
        <InfoHint label={copy.mineTitle} text={fmt(copy.mineSubtitle, { team: team.name })} />
      </div>
      <DataTable
        columns={mineColumns}
        {rows}
        getKey={(row) => row.key}
        empty={copy.emptyMine}
        ariaLabel={copy.mineTitle}
        label={fmt(copy.mineCount, { count: rows.length })}
      >
        {#snippet row(resource, context)}
          <Table.Cell class={context.cellClass("resource")}>{@render resourceCell(myResourceText(resource))}</Table.Cell>
          <Table.Cell class={context.cellClass("type")}>{typeLabel(resource)}</Table.Cell>
          <Table.Cell class={context.cellClass("level")}>
            {#key `${resource.key}:${currentChoice(resource)}:${resets}`}
              <Select.Root type="single" value={currentChoice(resource)} onValueChange={(value: string) => void choose(resource, value as ShareChoice)}>
                <Select.Trigger
                  class="w-36 tap-target"
                  aria-label={fmt(copy.levelFor, { name: resource.name })}
                  disabled={saving !== null}
                  data-testid="my-resource-level"
                  data-level={currentChoice(resource)}
                >
                  {levelLabel(currentChoice(resource))}
                </Select.Trigger>
                <Select.Content>
                  {#each levelChoices(resource.resourceType) as choice (choice)}
                    <Select.Item value={choice} class="pointer-coarse:min-h-11">{levelLabel(choice)}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            {/key}
          </Table.Cell>
        {/snippet}
        {#snippet details(resource)}
          <span class="text-muted-foreground text-xs">{typeLabel(resource)}</span>
        {/snippet}
      </DataTable>
    </section>
  {/if}
</div>

{#if operate}
  <ConfirmFrame
    bind:open={operateOpen}
    title={fmt(copy.operateTitle, { team: team.name, name: operate.row.name })}
    testId="share-operate-confirm"
    busy={operateBusy}
  >
    <p class="text-sm">{fmt(copy.operateWarning, { team: team.name, name: operate.row.name })}</p>
    {#if operateFailure}<p class="text-status-danger text-sm" role="alert" data-testid="share-operate-failure">{operateFailure}</p>{/if}
    <ConfirmActions
      label={copy.operateConfirm}
      busy={operateBusy}
      testId="share-operate-accept"
      cancelTestId="share-operate-cancel"
      onCancel={() => { operateOpen = false; }}
      onConfirm={() => void confirmOperate()}
    />
  </ConfirmFrame>
{/if}

{#if revoking}
  <ConfirmFrame
    bind:open={revokeOpen}
    title={fmt(copy.revokeTitle, { name: resourceName(revoking) })}
    testId="share-revoke-confirm"
    busy={revokeBusy}
  >
    <p class="text-sm">{fmt(copy.revokeWarning, { team: team.name })}</p>
    {#if revokeFailure}<p class="text-status-danger text-sm" role="alert" data-testid="share-revoke-failure">{revokeFailure}</p>{/if}
    <ConfirmActions
      label={copy.revoke}
      busy={revokeBusy}
      testId="share-revoke-accept"
      cancelTestId="share-revoke-cancel"
      onCancel={() => { revokeOpen = false; }}
      onConfirm={() => void confirmRevoke()}
    />
  </ConfirmFrame>
{/if}
