<script lang="ts">
  /**
   * The hosts page (2026-12 redesign, contract §7): the fleet as a table, and Add.
   *
   * ⚠ IT WAS A TAB OF THE SETTINGS DIALOG, and the host itself a page inside that tab, with the
   * add form, the install command, the update confirm and the delete confirm all opening on top
   * of it — popups on a popup. Now it is a page of the shell; Add, Edit and the install command
   * open the one edit panel (`HostEditor`), and a confirm is the only thing that opens over it.
   *
   * IT READS THE SHELL'S FEED, not a list of its own. Two copies of the fleet on one screen is a
   * bug waiting to happen, and refreshing the shared feed after a mutation updates everything.
   *
   * Reordering sends the WHOLE order rather than the moved pair — that makes the call idempotent,
   * so a dropped click leaves the list consistent instead of shuffled.
   */
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import CpuIcon from "@lucide/svelte/icons/cpu";
  import GaugeIcon from "@lucide/svelte/icons/gauge";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import TagIcon from "@lucide/svelte/icons/tag";
  import TypeIcon from "@lucide/svelte/icons/type";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import PowerIcon from "@lucide/svelte/icons/power";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import { providerLabel } from "@pdmux/core";
  import { usageAgeText, usageElsewhereText, usageResetText } from "@pdmux/ui";
  import { toast } from "svelte-sonner";
  import DataTable, { type DataTableColumn, type SortState } from "#lib/components/data-table.svelte";
  import PageHeader from "#lib/components/page-header.svelte";
  import SignInNotice from "#lib/desktop/sign-in-notice.svelte";
  import { page as appPage } from "$app/state";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { agentUpdateApi, hostsApi } from "#lib/dashboard/api.js";
  import { failureReasons, updateFailure, paneSlots, selectAllState, updateInFlight } from "#lib/dashboard/agent-update.js";
  import AgentUpdateDialog from "#lib/dashboard/components/agent-update-dialog.svelte";
  import AgentVersionCell from "#lib/dashboard/components/agent-version-cell.svelte";
  import BulkUpdateDialog from "#lib/dashboard/components/bulk-update-dialog.svelte";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { sayLeftBehind } from "#lib/host-credentials/left-behind.js";
  import HostDeleteNote from "#lib/host-credentials/host-delete-note.svelte";
  import HostIdentity from "#lib/dashboard/components/host-identity.svelte";
  import { disconnectedFor } from "#lib/dashboard/disconnected.js";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { hostAddress, hostState } from "#lib/dashboard/map.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { uiTranslate } from "#lib/dashboard/ui-i18n.js";
  import { causeMessage, codeMessage, agentUpdateMessage } from "#lib/dashboard/wording.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import type { SettingsShellData } from "#lib/settings/types.js";
  import { useHostEditor } from "./host-editor.svelte.js";
  import OriginFilter from "#lib/team-shares/origin-filter.svelte";
  import ShareBadge from "#lib/team-shares/share-badge.svelte";
  import { ALL_ORIGINS, matchesOrigin, mayManage, sharingOf, type OriginChoice } from "#lib/team-shares/list-origin.js";
  import { MediaQuery } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import UpdateFailureLines from "./update-failure-lines.svelte";
  import UpdateFailureChip from "#lib/dashboard/components/update-failure-chip.svelte";
  import HostHooksChip from "#lib/dashboard/components/host-hooks-chip.svelte";
  import { hostHookChip } from "./hook-words.js";
  import { hostStandingWords } from "./standing-words.js";
  import { HOST_CHIPS, chipCounts, fleetOrder, loadKind, matchesChip, matchesSearch, removalNote, shownChips, standing, topUsage, updateOffered, type HostChip } from "./host-filters.js";

  let { data }: { data: SettingsShellData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.hostsPage);
  const shell = useShellState();
  const hostRows = useHostRows();
  const editor = useHostEditor();

  let sort = $state<SortState | null>(null);
  let page = $state(1);
  let search = $state("");
  // `?show=never` chooses a chip on arrival (the session list's never-connected row leads here).
  const shown = appPage.url.searchParams.get("show");
  let chip = $state<HostChip>(HOST_CHIPS.includes(shown as HostChip) ? (shown as HostChip) : "all");

  /** `0` when the fleet never opted in — and when the loader could not ask. */
  const staleRetentionDays = $derived(data.fleet.staleHostRetentionDays ?? 0);
  const counts = $derived(chipCounts(shell.feed.hosts));
  const chips = $derived(shownChips(counts, chip));
  /** Team sharing: where each host comes from (null with the switch off), and the filter over it. */
  const sharing = $derived(new Map(shell.feed.hosts.map((host) => [host.id, sharingOf(host)])));
  let origin = $state<OriginChoice>(ALL_ORIGINS);
  const rows = $derived(
    fleetOrder(shell.feed.hosts).filter((host) => matchesChip(host, chip) && matchesSearch(host, search) && matchesOrigin(sharing.get(host.id) ?? null, origin)),
  );
  /** The owner's menu and tick-box: mine always, the organization's by role, a team's never (`mayManage`). */
  const owned = (host: HostView): boolean => mayManage(sharing.get(host.id) ?? null, data.canManage);
  /** The column's rows carry the live load and AI usage, so the table reads the same numbers. */
  const rowById = $derived(new Map(hostRows().map((row) => [row.host.id, row])));

  /**
   * Below 900px (the shell's one breakpoint) a row is the name, a second line with the address,
   * OS and agent, and the menu — the other columns come back at the width the shell stops stacking.
   */
  const NARROW_HIDDEN = "max-[899px]:hidden";

  /**
   * ⚠ THE EDIT PANEL DOCKS at 1200px and wider: it takes 480px beside the page instead of covering
   * the table's right columns (the shell narrows, `+layout.svelte`). The table then drops what
   * matters least — address, AI usage, sessions — so the edited row stays readable beside it.
   */
  const wide = new MediaQuery("min-width: 1200px");
  const docked = $derived(Boolean(editor?.mode) && wide.current);
  /** The host the panel is editing, marked in the table. */
  const editing = $derived(editor?.mode && editor.mode.kind !== "add" ? editor.mode.hostId : null);
  $effect(() => {
    const id = editing;
    if (!id) return;
    // After the shell narrowed: the row has to be visible beside the panel, not under it.
    requestAnimationFrame(() => document.querySelector(`[data-pdmux-host-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }));
  });

  const columns = $derived<DataTableColumn<HostView>[]>([
    ...(data.canManage ? [{ key: "select", label: i18n.t.dash.agent.selectAll, head: selectAllHead, class: `w-8 ${NARROW_HIDDEN}` }] : []),
    { key: "label", icon: TypeIcon, label: copy.columns.name, sortable: true },
    { key: "state", icon: CircleDotIcon, label: copy.columns.state, class: NARROW_HIDDEN },
    ...(docked ? [] : [{ key: "address", icon: GlobeIcon, label: copy.columns.addressOs, sortable: true, class: NARROW_HIDDEN, value: (host: HostView) => hostAddress(host) ?? "" }]),
    // Sorted by the VERDICT, not the number: grouping every outdated host together is what an
    // operator looks for, and `0.9.0` vs `0.10.0` sorts as text in a way nobody means.
    { key: "agentVersion", icon: TagIcon, label: i18n.t.dash.hosts.agentVersion, sortable: true, class: NARROW_HIDDEN, value: (host) => host.agentVersionState },
    { key: "load", icon: CpuIcon, label: copy.columns.load, class: NARROW_HIDDEN },
    ...(docked
      ? []
      : [
          { key: "usage", icon: GaugeIcon, label: copy.columns.usage, class: NARROW_HIDDEN },
          { key: "sessions", icon: SquareTerminalIcon, label: copy.columns.sessions, sortable: true, class: `w-16 text-right ${NARROW_HIDDEN}`, value: (host: HostView) => host.sessions?.length ?? 0 },
        ]),
    { key: "actions", label: "", class: "w-10" },
  ]);

  /** The state column and the dot's label: one word per state, from `hostStandingWords`. */
  const standingWords = (host: HostView): string => hostStandingWords(host, shell.feed.now, i18n.t);

  /** Pull the fleet again so the table AND the column show the change. */
  async function reload(): Promise<void> {
    await shell.feed.refresh();
    // The feed keeps the last good list on screen and records the code instead of throwing.
    if (shell.feed.error) toast.error(codeMessage(shell.feed.error, i18n.t));
  }

  const message = (cause: unknown): string => causeMessage(cause, i18n.t);
  const pct = (value: number | null | undefined): string => (value == null ? "—" : `${Math.round(value)}%`);

  // --- selection ------------------------------------------------------------
  /**
   * Selection is GENERAL, not "selected for update": every row ticks, and each ACTION decides what
   * it can do with the selection and says so in its own confirm. Select-all acts on the rows in
   * front of the operator (the chip and the search), never on hosts filtered out of sight.
   */
  let selectedIds = $state<string[]>([]);
  const selected = $derived(rows.filter((host) => owned(host) && selectedIds.includes(host.id)));
  const allBox = $derived(selectAllState(rows, selectedIds));
  let bulkBusy = $state(false);

  function toggleSelected(host: HostView, on: boolean): void {
    selectedIds = on ? [...new Set([...selectedIds, host.id])] : selectedIds.filter((id) => id !== host.id);
  }
  function toggleAll(on: boolean): void {
    selectedIds = on ? rows.map((host) => host.id) : [];
  }

  // --- agent update ---------------------------------------------------------
  /** Panes this browser has open, so the confirmation can count what it costs. */
  const openPanes = $derived(paneSlots(shell.layout.slots));

  let updateOpen = $state(false);
  let updating = $state<HostView | null>(null);

  function askUpdate(host: HostView): void {
    updating = host;
    updateOpen = true;
  }

  /** Update failures name the host's own condition; the map lives in `wording.ts`. */
  const updateMessage = (cause: unknown): string => agentUpdateMessage(cause, i18n.t);

  async function runUpdate(host: HostView): Promise<void> {
    try {
      await agentUpdateApi.host(host.id, { version: host.latestAgentVersion });
      await reload();
    } catch (cause: unknown) {
      toast.error(updateMessage(cause));
    }
  }

  // --- bulk update ----------------------------------------------------------
  let bulkUpdateOpen = $state(false);

  /**
   * Report the OUTCOME, not "it worked".
   *
   * The endpoint stops after two refusals, so a batch can end with hosts started,
   * hosts refused and hosts never attempted all at once. Grouping the failures by
   * code is the finding: the same code on several hosts says the release is bad,
   * one code per host says the hosts are.
   */
  async function runBulkUpdate(hosts: HostView[], version: string): Promise<void> {
    if (hosts.length === 0 || bulkBusy) return;
    bulkBusy = true;
    try {
      const outcome = await agentUpdateApi.fleet(
        hosts.map((host) => host.id),
        version,
      );
      if (outcome.failed.length > 0) {
        const { lines, more } = failureReasons(outcome.failed, i18n.t.dash.agent.reason);
        toast.error(fmt(i18n.t.dash.agent.bulkFailed, { count: outcome.failed.length, version: outcome.version }), {
          description: UpdateFailureLines,
          componentProps: {
            lines: [
              ...lines.map((line) => fmt(i18n.t.dash.agent.bulkReasonLine, { reason: line.reason, count: line.count })),
              ...(more > 0 ? [fmt(i18n.t.dash.agent.bulkMoreReasons, { count: more })] : []),
            ],
          },
          // Each host's row says its own reason (the agent column).
          action: { label: i18n.t.dash.agent.bulkSeeHosts, onClick: () => void goto("/hosts") },
        });
      }
      if (outcome.stopped) {
        toast.error(fmt(i18n.t.dash.agent.bulkStopped, { count: outcome.notAttempted.length }));
      }
      selectedIds = [];
      await reload();
    } catch (cause: unknown) {
      toast.error(updateMessage(cause));
    } finally {
      bulkBusy = false;
    }
  }

  // --- bulk delete ----------------------------------------------------------
  let bulkDeleteOpen = $state(false);

  /**
   * Delete the selection, ONE AT A TIME, and report what actually happened.
   *
   * SEQUENTIAL, NOT `Promise.all`. Deleting a host is not one row going away — the
   * server takes its services, tokens, enrollment code and collected history with it,
   * and firing a dozen of those cascades at once is load nobody asked for on a
   * database that is also serving somebody's live dashboard. Serial is also the only
   * order in which a partial result means anything.
   *
   * ⚠ A FAILURE DOES NOT STOP THE REST, and that is the deliberate half. The operator
   * asked for these hosts to go; one that refuses is a fact to report, not a reason
   * to leave the other ten in a state nobody chose. There is no server call that does
   * this as one unit, so the honest thing is to finish and say plainly how many did
   * not make it.
   */
  async function runBulkDelete(): Promise<void> {
    const doomed = selected;
    if (doomed.length === 0 || bulkBusy) return;
    bulkBusy = true;
    let removed = 0;
    const failed: string[] = [];
    const left = new Set<string>();
    try {
      for (const host of doomed) {
        try {
          for (const name of (await hostsApi.remove(host.id)).credentialsLeft ?? []) left.add(name);
          removed += 1;
        } catch {
          failed.push(host.label);
        }
      }
      if (removed > 0) toast.success(fmt(i18n.t.dash.agent.bulkDeleted, { count: removed }));
      // Named, not counted: "3 could not be deleted" sends somebody hunting through
      // the table for which three.
      if (failed.length > 0) {
        toast.error(`${fmt(i18n.t.dash.agent.bulkDeleteFailed, { count: failed.length })}: ${failed.join(", ")}`);
      }
      sayLeftBehind([...left], i18n.t);
      selectedIds = [];
      await reload();
    } finally {
      bulkBusy = false;
    }
  }

  // --- enable / reorder / delete -------------------------------------------
  async function setEnabled(host: HostView, enabled: boolean): Promise<void> {
    try {
      await hostsApi.setEnabled(host.id, enabled);
      await reload();
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  async function move(host: HostView, delta: number): Promise<void> {
    const ordered = [...shell.feed.hosts].sort((a, b) => a.sortOrder - b.sortOrder);
    const from = ordered.findIndex((row) => row.id === host.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ordered.length) return;
    const moved = ordered[from];
    const target = ordered[to];
    if (!moved || !target) return;
    ordered[from] = target;
    ordered[to] = moved;
    try {
      await hostsApi.reorder(ordered.map((row) => row.id));
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
    await reload();
  }

  let deleteOpen = $state(false);
  let deleting = $state<HostView | null>(null);

  function askDelete(host: HostView): void {
    deleting = host;
    deleteOpen = true;
  }

  async function confirmDelete(): Promise<void> {
    const host = deleting;
    if (!host) return;
    try {
      // Through the shell, not `hostsApi` directly: it refreshes the fleet AND drops
      // any pane still pointed at the host, which is the half a screen cannot do for
      // itself. Same call the card's own Delete makes.
      sayLeftBehind(await shell.removeHost(host.id), i18n.t);
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }
</script>

<!-- The shell owns the viewport, so this page owns its own scrolling (ARCHITECTURE §7). Its children keep their
     height: the table hides its overflow, so it would shrink to the screen and cut the last hosts off. -->
<div class="flex h-full min-h-0 flex-col gap-4 *:shrink-0 overflow-y-auto p-4 min-[900px]:p-6" data-testid="hosts-panel" data-pdmux-region="page">
  <PageHeader title={i18n.t.dash.hosts.title}>
    {#snippet actions()}
      {#if data.canManage && editor}
        <Button class="tap-target" onclick={() => editor.add()} data-testid="host-add"><PlusIcon />{i18n.t.dash.hosts.add}</Button>
      {/if}
    {/snippet}
  </PageHeader>

  <SignInNotice />

  <div class="flex flex-wrap items-center gap-2" data-testid="hosts-toolbar">
    <label class="bg-surface-recess focus-within:ring-ring/50 flex h-8 w-full items-center gap-1.5 rounded-md px-2.5 focus-within:ring-2 min-[900px]:w-60 pointer-coarse:h-11">
      <SearchIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <input
        class="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-ui outline-none"
        type="search"
        placeholder={copy.search}
        aria-label={copy.search}
        bind:value={search}
        oninput={() => (page = 1)}
        data-testid="hosts-search"
      />
    </label>
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label={copy.filterLabel} data-testid="hosts-chips">
      {#each chips as value (value)}
        <Button
          variant={chip === value ? "secondary" : "outline"}
          size="sm"
          class="rounded-full pointer-coarse:h-11"
          aria-pressed={chip === value}
          onclick={() => {
            chip = value;
            page = 1;
          }}
          data-testid={`hosts-chip-${value}`}
        >
          {copy.chips[value]} <span class="text-muted-foreground tabular-nums">{counts[value]}</span>
        </Button>
      {/each}
    </div>
    <OriginFilter items={[...sharing.values()]} bind:value={origin} testId="hosts-origin" onchange={() => (page = 1)} />
  </div>

  <!-- The actions for a selection, and NOTHING when there is none. A batch is not a phone
       gesture: hidden at the same 900px the tick-boxes are. -->
  {#if data.canManage && selected.length > 0}
    <div class="border-line-soft flex flex-wrap items-center gap-3 rounded-md border p-3 {NARROW_HIDDEN}" data-testid="bulk-bar">
      <span class="text-ui font-medium" data-testid="bulk-count">{fmt(i18n.t.dash.agent.selected, { count: selected.length })}</span>
      <div class="ms-auto flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onclick={() => (selectedIds = [])} data-testid="bulk-clear">{i18n.t.dash.agent.bulkClear}</Button>
        <Button size="sm" variant="destructive" disabled={bulkBusy} onclick={() => (bulkDeleteOpen = true)} data-testid="bulk-delete">{i18n.t.dash.agent.bulkDelete}</Button>
        <Button size="sm" variant="outline" disabled={bulkBusy} onclick={() => (bulkUpdateOpen = true)} data-testid="bulk-update">{i18n.t.dash.agent.update}</Button>
      </div>
    </div>
  {/if}

  <DataTable
    {columns}
    {rows}
    getKey={(host) => host.id}
    empty={shell.feed.hosts.length === 0 ? i18n.t.dash.hosts.empty : copy.noMatch}
    bind:sort
    bind:page
    perPage={0}
    label={i18n.t.dash.hosts.title}
  >
    {#snippet row(host)}
      {@const state = hostState(host)}
      {@const where = standing(host)}
      {@const live = rowById.get(host.id)}
      {@const usage = live ? topUsage(live.agents) : null}
      {@const measured = usage?.age ? usageAgeText(usage.age, uiTranslate(i18n.t)) : ""}
      {@const note = removalNote(host.lastSeenAt, staleRetentionDays, Date.now())}
      {@const address = [hostAddress(host), host.os].filter(Boolean).join(" · ")}
      {@const marked = editing === host.id ? "bg-state-selected" : ""}
      {@const failed = updateFailure(host, i18n.t.dash.agent)}
      {@const hooks = hostHookChip(host, i18n.t)}
      {#if data.canManage}
        <Table.Cell class="w-8 {NARROW_HIDDEN} {marked}">
          <!-- Never disabled: this box means "I picked this host", not "this host can be updated". -->
          {#if owned(host)}<Checkbox
            checked={selectedIds.includes(host.id)}
            aria-label={fmt(i18n.t.dash.agent.bulkSelectRow, { label: host.label })}
            onCheckedChange={(on: boolean) => toggleSelected(host, on)}
            data-testid={`host-select-${host.label}`}
          />{/if}
        </Table.Cell>
      {/if}
      <!-- A host that never connected is one QUIET row: a muted name, its state in words, and the
           other cells blank. Colour is kept for what needs somebody to act (2026-12 review). -->
      <Table.Cell class="max-w-0 min-[900px]:max-w-none pointer-coarse:relative {marked}" data-pdmux-host-row={host.id} data-pdmux-standing={where} aria-selected={editing === host.id ? "true" : undefined}>
        <div class="flex min-w-0 items-center gap-2">
          <HostIdentity host={host} {state} label={standingWords(host)} />
          <!-- On touch the name's link takes its whole cell: the 20px name is not a fingertip, the row is. -->
          <a class={["min-w-0 truncate hover:underline pointer-coarse:after:absolute pointer-coarse:after:inset-0", where === "never" ? "text-muted-foreground" : "font-medium"]} href={`/hosts/${host.id}`} data-testid={`host-open-${host.label}`}>{host.label}</a>
          {#if !host.enabled}<StatusChip>{i18n.t.dash.hosts.disabled}</StatusChip>{/if}
          <ShareBadge sharing={sharing.get(host.id) ?? null} testId={`host-share-${host.label}`} />
          {#if where === "connected" && live}
            <!-- The phone's bars, at the row's end (`04-host-phone-light.png`). -->
            <span class="ms-auto min-[900px]:hidden">{@render bars(live.resources.cpuPct, live.resources.memPct, "w-24")}</span>
          {/if}
        </div>
        <!-- The phone's second line: the address when there is one, otherwise the state in words. It starts where the
             name does: the host's 18px mark and the 8px gap. -->
        <div class="flex min-w-0 items-center gap-2 ps-6.5 min-[900px]:hidden">
          <p class="text-muted-foreground min-w-0 truncate text-xs" data-pdmux-host-meta>
            {where === "connected" && address ? [address, host.agentVersion].filter(Boolean).join(" · ") : standingWords(host)}
          </p>
          <!-- A failed update says so here too, in the same one word as the table's agent column. -->
          {#if failed}
            <UpdateFailureChip word={failed.word} sentence={failed.sentence} />
          {/if}
          <!-- A connected host behind on its hooks: one quiet chip, here on a phone and in the state column on a PC. -->
          {#if hooks}<HostHooksChip chip={hooks} testId={`host-hooks-chip-phone-${host.label}`} />{/if}
        </div>
      </Table.Cell>
      <Table.Cell class="{NARROW_HIDDEN} {marked}" data-testid={`host-state-${host.label}`}>
        <span class="flex flex-wrap items-center gap-1.5">
          <span class="text-muted-foreground text-xs" data-testid={where === "never" ? `host-never-${host.label}` : undefined}>{standingWords(host)}</span>
          {#if note}
            <StatusChip kind={note.kind === "due" ? "danger" : "warning"}>
              <span data-testid={`host-removal-${host.label}`}>{note.kind === "due" ? i18n.t.dash.hosts.removalDue : fmt(i18n.t.dash.hosts.removalIn, { days: note.days })}</span>
            </StatusChip>
          {/if}
          {#if hooks}<HostHooksChip chip={hooks} testId={`host-hooks-chip-${host.label}`} />{/if}
        </span>
      </Table.Cell>
      {#if !docked}
        <!-- `hostAddress`, not the raw column: a loopback address is every machine's name for itself. -->
        <Table.Cell class="text-muted-foreground {NARROW_HIDDEN} {marked}" data-testid={`host-address-${host.label}`}>{address}</Table.Cell>
      {/if}
      <Table.Cell class="{NARROW_HIDDEN} {marked}">
        {#if host.lastSeenAt !== null}
          {#if host.agentVersionState === "outdated" || host.agentVersionState === "incompatible" || updateInFlight(host.lastUpdate)}
            <AgentVersionCell {host} />
          {:else}
            <span class="text-muted-foreground tabular-nums">{host.agentVersion ?? ""}</span>
          {/if}
        {/if}
      </Table.Cell>
      <Table.Cell class="{NARROW_HIDDEN} {marked}" data-testid={`host-load-${host.label}`}>
        {#if where === "connected" && live}{@render bars(live.resources.cpuPct, live.resources.memPct, "w-32")}{/if}
      </Table.Cell>
      {#if !docked}
        <Table.Cell class="{NARROW_HIDDEN} {marked}">
          {#if usage}
            <!-- An old value keeps its colour: at least so much is used until the limit resets. -->
            <StatusChip kind={loadKind(usage.usedPct)} class={usage.age?.stale ? "opacity-60" : undefined}>{providerLabel(usage.provider)} {Math.round(usage.usedPct)}%</StatusChip>
            {#if usage.elsewhere}<span class="sr-only">{usageElsewhereText(uiTranslate(i18n.t))}</span>{/if}
          {/if}
          <!-- Under the chip, not in it: in one line the table no longer fitted beside the shell's columns at 1200px. -->
          {#if usage?.reset}<span class="text-muted-foreground text-2xs block" data-testid={`host-usage-reset-${host.label}`}>{usageResetText(usage.reset, uiTranslate(i18n.t))}</span>{/if}
          {#if measured}<span class="text-muted-foreground text-2xs block" data-testid={`host-usage-age-${host.label}`}>{measured}</span>{/if}
        </Table.Cell>
        <Table.Cell class="text-right tabular-nums {NARROW_HIDDEN} {marked}">{where === "connected" ? (host.sessions?.length ?? 0) : ""}</Table.Cell>
      {/if}
      <Table.Cell class="w-10 text-right {marked}">
        {#if owned(host)}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button {...props} variant="ghost" size="icon-sm" class="pointer-coarse:size-11" aria-label={fmt(copy.menu, { host: host.label })} data-testid={`host-menu-${host.label}`}>
                  <EllipsisIcon class="size-4" aria-hidden="true" />
                </Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end" class="w-52">
              <!-- A host with no agent yet: the install command is what it needs, so it leads. -->
              {#if where === "never"}
                <DropdownMenu.Item onSelect={() => editor?.install(host.id)} data-testid={`host-install-${host.label}`}><SquareTerminalIcon aria-hidden="true" />{i18n.t.dash.enroll.menu}</DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => editor?.edit(host.id)} data-testid={`host-edit-${host.label}`}><PencilIcon aria-hidden="true" />{i18n.t.dash.hosts.edit}</DropdownMenu.Item>
              {:else}
                <DropdownMenu.Item onSelect={() => editor?.edit(host.id)} data-testid={`host-edit-${host.label}`}><PencilIcon aria-hidden="true" />{i18n.t.dash.hosts.edit}</DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => editor?.install(host.id)} data-testid={`host-install-${host.label}`}><SquareTerminalIcon aria-hidden="true" />{i18n.t.dash.enroll.menu}</DropdownMenu.Item>
              {/if}
              <!-- `ahead` gets no update: that host is a developer on a local build. -->
              {#if updateOffered(host)}
                <DropdownMenu.Item disabled={updateInFlight(host.lastUpdate)} onSelect={() => askUpdate(host)} data-testid={`host-update-${host.label}`}><DownloadIcon aria-hidden="true" />{i18n.t.dash.agent.update}</DropdownMenu.Item>
              {/if}
              <DropdownMenu.Item onSelect={() => void setEnabled(host, !host.enabled)}><PowerIcon aria-hidden="true" />{host.enabled ? i18n.t.dash.hosts.disable : i18n.t.dash.hosts.enable}</DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={() => void move(host, -1)}><ArrowUpIcon aria-hidden="true" />{i18n.t.dash.hosts.moveUp}</DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => void move(host, 1)}><ArrowDownIcon aria-hidden="true" />{i18n.t.dash.hosts.moveDown}</DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item variant="destructive" onSelect={() => askDelete(host)} data-testid={`host-delete-${host.label}`}><Trash2Icon aria-hidden="true" />{i18n.t.dash.hosts.delete}</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        {/if}
      </Table.Cell>
    {/snippet}
  </DataTable>
</div>

<AgentUpdateDialog bind:open={updateOpen} host={updating} slots={openPanes} onConfirm={runUpdate} />

<!-- `fleet` is the WHOLE feed, not `rows`: the canary may be a host a search has hidden. -->
<BulkUpdateDialog bind:open={bulkUpdateOpen} hosts={selected} fleet={shell.feed.hosts} slots={openPanes} onConfirm={runBulkUpdate} />

<!-- For a batch the thing you can be wrong about is HOW MANY, so the count is what gets retyped,
     and the list above it is what makes that number checkable. -->
<ConfirmDialog
  bind:open={bulkDeleteOpen}
  title={fmt(i18n.t.dash.agent.bulkDeleteTitle, { count: selected.length })}
  warning={fmt(i18n.t.dash.agent.bulkDeleteWarning, { count: selected.length })}
  label={String(selected.length)}
  confirmLabel={i18n.t.dash.agent.bulkDelete}
  testId="bulk-delete-confirm"
  details={bulkDeleteList}
  onConfirm={runBulkDelete}
/>

{#snippet bars(cpu: number | null | undefined, mem: number | null | undefined, width: string)}
  {#if typeof cpu === "number" || typeof mem === "number"}
  <span class="grid {width} grid-cols-[2.25rem_1fr_2.25rem] items-center gap-x-1.5 text-2xs tabular-nums" data-pdmux-host-load>
    <!-- A value the host has not reported yet is not drawn: no meter and no dash (home does the same). -->
    {#each [["CPU", cpu], ["MEM", mem]].filter(([, reading]) => typeof reading === "number") as [name, value] (name)}
      {@const num = typeof value === "number" ? value : null}
      <span class="text-muted-foreground">{name}</span>
      <span class="bg-track block h-1 overflow-hidden rounded-full" aria-hidden="true">
        <span class={["block h-full rounded-full", num == null ? "" : num >= 90 ? "bg-status-danger" : num >= 75 ? "bg-status-warning" : "bg-muted-foreground"]} style={`width:${Math.max(0, Math.min(100, num ?? 0))}%`}></span>
      </span>
      <span class="text-end">{pct(num)}</span>
    {/each}
  </span>
  {/if}
{/snippet}

{#snippet selectAllHead()}
  <Checkbox
    checked={allBox.checked}
    indeterminate={allBox.indeterminate}
    aria-label={i18n.t.dash.agent.selectAll}
    onCheckedChange={(on: boolean) => toggleAll(on)}
    data-testid="host-select-all"
  />
{/snippet}

{#snippet bulkDeleteList()}
  <ul class="space-y-0.5" data-testid="bulk-delete-list">
    {#each selected as host (host.id)}
      <li>
        <div class="flex items-center justify-between gap-3">
          <span class="truncate font-medium">{host.label}</span>
          <span class="text-muted-foreground shrink-0">{hostAddress(host) ?? "—"}</span>
        </div>
        <HostDeleteNote hostId={host.id} />
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet credentialsLeft()}{#if deleting}<HostDeleteNote hostId={deleting.id} />{/if}{/snippet}

<ConfirmDialog
  bind:open={deleteOpen}
  title={i18n.t.dash.hosts.deleteTitle}
  warning={fmt(i18n.t.dash.hosts.deleteWarning, { label: deleting?.label ?? "" })}
  label={deleting?.label ?? ""}
  details={credentialsLeft}
  confirmLabel={i18n.t.dash.hosts.delete}
  testId="host-delete"
  onConfirm={confirmDelete}
/>
