<script lang="ts">
  /**
   * The terminal page's list column at desktop widths (2026-12 redesign, B): find a session, the
   * sessions that need a person, then each host with its load and the rest of its sessions.
   *
   * ⚠ IT REPLACES THE HOST TREE AND THE HOST PANEL AT THIS WIDTH. The tree drew a host as a menu row
   * and its sessions as a sub-list under a fold, and a panel at the foot held the selected host's
   * numbers; finding a session meant knowing its host first. Here the sessions are the rows, the
   * host is a 28px head with two bars (CPU and memory), and everything else about a host is one
   * click away on its page (`⋯`, then settings). The phone keeps the tree in its servers view
   * (`shell-sidebar.svelte`) until its own redesign.
   *
   * ⚠ EVERY LINE OF A ROW STARTS AT THE NAME'S x (`ui-changes.md`, one left edge per row). The
   * second line of a waiting session, the host head's name and the session names share that x;
   * only the fold chevron and the row's icon sit in the margin before it.
   *
   * The test ids and data attributes of the tree (`data-pdmux-host`, `data-pdmux-fold`,
   * `data-pdmux-name`, `data-pdmux-host-menu`, `data-pdmux-session`, `data-pdmux-add-host`) are
   * kept, so the specs and the desktop smokes that reach a host or a session still find it.
   */
  import type { LucideIcon } from "@lucide/svelte";
  import { goto } from "$app/navigation";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import CircleArrowUpIcon from "@lucide/svelte/icons/circle-arrow-up";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import ListFilterIcon from "@lucide/svelte/icons/list-filter";
  import LocateIcon from "@lucide/svelte/icons/locate";
  import ScrollTextIcon from "@lucide/svelte/icons/scroll-text";
  import SquarePlusIcon from "@lucide/svelte/icons/square-plus";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import PowerIcon from "@lucide/svelte/icons/power";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import XIcon from "@lucide/svelte/icons/x";
  import type { RelativeAge } from "@pdmux/core";
  import type { Translate } from "@pdmux/ui";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { powerItems, type PowerItem } from "#lib/vm/power.js";
  import type { VmPowerController } from "#lib/vm/power-controller.svelte.js";
  import type { HostView } from "../types.js";
  import type { ShellHostRow } from "../host-rows.svelte.js";
  import { useShellState } from "../shell-state.svelte.js";
  import { revealSession } from "../reveal-session.js";
  import { managedSessions, type SessionStatusFilter } from "../session-manager.js";
  import { sessionListGroups, type ListedSession } from "../session-list.js";
  import { renameSlotSessions } from "@pdmux/core";
  import { SESSION_NAME_PATTERN } from "@pdmux/protocol/terminal";
  import { terminalWindowUrl } from "../terminal-window.js";
  import { canRename, renameSession } from "../session-rename.js";
  import SessionTerminateDialog from "./session-terminate-dialog.svelte";
  import ReachDot from "./reach-dot.svelte";
  import { disconnectedFor, disconnectedWords } from "../disconnected.js";
  import { sessionPhase } from "../session-phase.js";
  import { sessionCell } from "../reveal-session.js";
  import { tick } from "svelte";
  import AttentionCount from "./attention-count.svelte";

  let {
    rows,
    connection,
    canManage,
    power,
    t,
    onAddHost,
    onUpdateAgent,
    onToggleCollapse,
    onMove,
  }: {
    rows: readonly ShellHostRow[];
    connection: "online" | "reconnecting" | "offline";
    canManage: boolean;
    power: VmPowerController;
    t: Translate;
    /** Absent = no `+` (a viewer who cannot change the fleet). */
    onAddHost?: () => void;
    onUpdateAgent: (hostId: string, anchor: HTMLElement) => void;
    onToggleCollapse: (hostId: string) => void;
    onMove: (from: number, to: number) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  const manager = $derived(i18n.t.sessionManager);
  const shell = useShellState();

  let search = $state("");
  let status = $state<SessionStatusFilter>("");
  const FILTERS: SessionStatusFilter[] = ["", "attention", "working", "free"];
  const filterLabel = (value: SessionStatusFilter): string => (value ? manager.statusFilter[value] : manager.statusFilter.all);

  const groups = $derived(
    sessionListGroups(
      rows,
      (row) => row.host.id,
      managedSessions(rows.map((row) => row.view), search, status, shell.feed.now),
      shell.layout,
    ),
  );
  const filtering = $derived(search.trim() !== "" || status !== "");

  const reachLabel = (state: "online" | "offline" | "unknown"): string =>
    state === "offline" ? t("pdmux.host.stopped", "stopped") : state === "unknown" ? t("pdmux.host.unknown", "unknown") : t("pdmux.host.online", "online");

  function age(value: RelativeAge | undefined): string {
    if (!value?.known) return "";
    if (value.unit === "now") return i18n.t.overview.terminals.justNow;
    return fmt(value.unit === "hour" ? i18n.t.pdmux.pane.activity.hours : i18n.t.pdmux.pane.activity.minutes, { n: value.value });
  }


  /** A load bar's fill: the status colour once it is hot, the foreground's muted tone otherwise. */
  function barTone(pct: number | null | undefined): string {
    if (pct == null) return "bg-transparent";
    if (pct >= 90) return "bg-status-danger";
    if (pct >= 75) return "bg-status-warning";
    return "bg-muted-foreground";
  }
  const pctWords = (pct: number | null | undefined): string => (pct == null ? "—" : `${Math.round(pct)}%`);

  const POWER_ICONS: Partial<Record<PowerItem["label"], LucideIcon>> = { hibernate: MoonIcon };

  // One row at a time is renamed in place; its draft and refusal live here, not in the row.
  let renaming = $state<string | null>(null);
  let draft = $state("");
  let renameError = $state("");
  let renameBusy = $state(false);
  let terminating = $state<ListedSession | null>(null);
  let terminateOpen = $state(false);

  function startRename(session: ListedSession): void {
    renaming = session.key;
    draft = session.name;
    renameError = "";
  }
  function cancelRename(): void {
    renaming = null;
    renameError = "";
  }
  async function saveRename(event: SubmitEvent, session: ListedSession): Promise<void> {
    event.preventDefault();
    if (renameBusy) return;
    const name = draft.trim();
    if (name === session.name) return cancelRename();
    if (!SESSION_NAME_PATTERN.test(name)) {
      renameError = i18n.t.sessionRename.hint;
      return;
    }
    renameBusy = true;
    try {
      const renamed = await renameSession(session.slot, name, i18n.t.sessionRename);
      // The panes showing it follow the new name, as the rename dialog's do.
      const next = renameSlotSessions(shell.layout, renamed.hostId, renamed, renamed.name);
      if (next !== shell.layout) shell.apply(next);
      renaming = null;
      renameError = "";
      await shell.feed.refresh();
    } catch (cause: unknown) {
      renameError = cause instanceof Error ? cause.message : i18n.t.sessionRename.failed;
    } finally {
      renameBusy = false;
    }
  }

  /**
   * The output sheet is the pane's own (`TerminalPane`'s history), so there is one viewer: bring
   * the session into a pane, then press that pane's output button once it is drawn.
   */
  async function showOutput(session: ListedSession): Promise<void> {
    await revealSession(shell, session.slot, false);
    const slotId = shell.layout.slots[sessionCell(shell.layout.slots, session.slot)]?.id;
    if (!slotId) return;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await tick();
      const button = document.querySelector<HTMLButtonElement>(`[data-pdmux-pane='${CSS.escape(slotId)}'] [data-pdmux-history]`);
      if (button) return button.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // The focused pane's row is the one selected row; keep it in view on arrival and whenever focus
  // moves ("nearest": a row already on screen does not move).
  let listElement = $state<HTMLElement | null>(null);
  const selectedKey = $derived(
    [...groups.attention, ...groups.hosts.flatMap((group) => group.sessions)].find((session) => session.selected)?.key ?? null,
  );
  $effect(() => {
    if (!selectedKey || !listElement) return;
    const key = selectedKey;
    void tick().then(() => {
      listElement?.querySelector<HTMLElement>(`[data-pdmux-session-key='${CSS.escape(key)}']`)?.scrollIntoView({ block: "nearest" });
    });
  });

  function hostMenuTrigger(hostId: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(`[data-pdmux-host='${CSS.escape(hostId)}'] [data-pdmux-host-menu]`);
  }

  // A fine pointer keeps 30px rows; a finger gets 44px (the overlay range is reachable by touch on a tablet).
  const ROW = "h-7.5 pointer-coarse:h-11";
  // Shown on hover and focus with a fine pointer, always under a finger (there is no hover).
  const REVEAL = "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100";
</script>

<aside
  class="bg-sidebar text-sidebar-foreground border-line-soft flex min-h-0 flex-col border-e"
  aria-label={copy.list.label}
  data-pdmux-sidebar
  data-pdmux-connection={connection}
  data-testid="shell-sidebar"
>
  <div class="flex h-10 shrink-0 items-center gap-1 px-2" data-testid="session-list-head">
    <label class="bg-surface-recess focus-within:ring-ring/50 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 focus-within:ring-2">
      <SearchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <input
        class="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-ui outline-none"
        type="search"
        placeholder={manager.searchPlaceholder}
        aria-label={manager.searchBy}
        bind:value={search}
        data-testid="session-list-search"
      />
    </label>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant={status ? "secondary" : "ghost"} size="icon-sm" title={manager.filter} aria-label={`${manager.filter}: ${filterLabel(status)}`} data-testid="session-list-filter">
            <ListFilterIcon class="size-4" aria-hidden="true" />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-48">
        <DropdownMenu.RadioGroup value={status || "all"} onValueChange={(value) => (status = value === "all" ? "" : (value as SessionStatusFilter))}>
          {#each FILTERS as value (value)}
            <DropdownMenu.RadioItem value={value || "all"} data-testid={`session-list-filter-${value || "all"}`}>{filterLabel(value)}</DropdownMenu.RadioItem>
          {/each}
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
    {#if onAddHost}
      <Button variant="ghost" size="icon-sm" title={copy.addHost} aria-label={copy.addHost} onclick={onAddHost} data-testid="shell-hosts-add" data-pdmux-add-host>
        <PlusIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </div>

  <div bind:this={listElement} class="min-h-0 flex-1 overflow-y-auto px-2 pb-2 [scrollbar-gutter:stable] [scrollbar-width:thin]" data-testid="session-list-body" data-sidebar="content">
    {#if connection !== "online"}
      <!-- The rows below are the last answer, not a current one; this says why. -->
      <p class="border-destructive text-destructive my-1 rounded-md border px-2.5 py-1.5 text-xs" role="status" aria-live="polite" data-pdmux-sidebar-notice={connection}>
        {t("pdmux.sidebar.connectionLost", "Server connection lost — status unknown")}
      </p>
    {/if}

    {#if groups.attention.length > 0}
      <section class="pt-1" aria-labelledby="session-list-attention" data-testid="session-list-attention">
        <h2 id="session-list-attention" class="text-muted-foreground flex h-6 items-center gap-1.5 ps-1 text-2xs font-medium">
          {manager.statusFilter.attention}
          <AttentionCount count={groups.attention.length} />
        </h2>
        <ul class="flex flex-col gap-0.5">
          {#each groups.attention as session (session.key)}
            <li>{@render sessionRow(session, true)}</li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if rows.length === 0}
      <p class="text-muted-foreground px-2 py-1.5 text-sm" data-pdmux-empty="hosts">{t("pdmux.sidebar.empty", "No hosts registered yet.")}</p>
    {/if}
    <ul class="flex flex-col pt-1" aria-label={copy.hosts} data-testid="shell-hosts">
      {#each groups.hosts as group, index (group.hostId)}
        {@render hostGroup(group.row, group.sessions, index)}
      {/each}
    </ul>
  </div>
</aside>

<SessionTerminateDialog bind:open={terminateOpen} slot={terminating?.slot ?? null} hostName={terminating?.hostName} onTerminated={() => shell.feed.refresh()} />

{#snippet statusMark(session: ListedSession)}
  {@const activity = session.activity}
  {#if activity && activity.tone !== "free"}
    <span class="text-muted-foreground flex shrink-0 items-center gap-1 text-2xs tabular-nums" data-tone={activity.tone}>
      {#if activity.tone === "working" || activity.tone === "typing"}
        <LoaderCircleIcon class="text-status-info size-3 motion-safe:animate-spin" aria-hidden="true" />
      {:else if activity.tone === "ready"}
        <CircleCheckIcon class="text-status-success size-3" aria-hidden="true" />
      {/if}
      <span class="sr-only" data-pdmux-phase-word>{i18n.t.pdmux.pane.phase[sessionPhase(activity)]}</span>
      {age(activity.age)}
    </span>
  {/if}
  {#if session.pane}
    <span
      class="border-line-soft text-muted-foreground flex h-4 min-w-4 shrink-0 items-center justify-center rounded border px-0.5 text-2xs tabular-nums"
      title={fmt(copy.list.pane, { n: session.pane })}
      data-pdmux-pane-number={session.pane}
    ><span aria-hidden="true">{session.pane}</span><span class="sr-only">{fmt(copy.list.pane, { n: session.pane })}</span></span>
  {/if}
{/snippet}

{#snippet sessionRow(session: ListedSession, waiting: boolean)}
  {@const Icon = session.activity?.ai ? SparklesIcon : SquareTerminalIcon}
  {@const rowClass = [
    "group/row relative flex w-full items-center rounded-md",
    waiting ? "min-h-11" : ROW,
    session.selected ? "bg-state-selected" : "hover:bg-state-hover",
  ]}
  {#if renaming === session.key}
    <form class={[...rowClass, "gap-2 ps-5 pe-1"]} onsubmit={(event) => void saveRename(event, session)} data-pdmux-session-rename={session.name}>
      <Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <input
        class="border-input bg-background focus-visible:ring-ring/50 h-6 min-w-0 flex-1 rounded-sm border px-1 text-ui outline-none focus-visible:ring-2 pointer-coarse:h-9"
        bind:value={draft}
        maxlength={32}
        readonly={renameBusy}
        autocomplete="off"
        autocapitalize="none"
        spellcheck={false}
        aria-label={i18n.t.sessionRename.name}
        aria-describedby="session-list-rename-note"
        aria-invalid={renameError ? "true" : undefined}
        title={copy.list.renameHint}
        onkeydown={(event) => {
          if (event.key !== "Escape") return;
          // The list's own Escape (closing the floating list) is not this one.
          event.stopPropagation();
          cancelRename();
        }}
        onblur={() => {
          if (!renameBusy) cancelRename();
        }}
        {@attach (node: HTMLInputElement) => {
          node.focus();
          node.select();
        }}
        data-testid="session-list-rename-input"
      />
    </form>
    <p id="session-list-rename-note" class={["ps-10.5 pe-2 text-2xs", renameError ? "text-destructive" : "sr-only"]} role={renameError ? "alert" : undefined}>{renameError || copy.list.renameHint}</p>
  {:else}
    <div class={rowClass}>
      <!-- A button: an `<a>` without an address is not reachable by keyboard. F2 renames, as a file list does. -->
      <button
        type="button"
        class={["focus-visible:ring-ring/50 flex h-full min-h-[inherit] w-full items-center gap-2 rounded-md ps-5 pe-2 text-start outline-none focus-visible:ring-2", waiting ? "py-1" : ""]}
        aria-current={session.selected ? "true" : undefined}
        onclick={() => void revealSession(shell, session.slot, false)}
        onkeydown={(event) => {
          if (event.key === "F2" && session.online && canRename(session.slot)) {
            event.preventDefault();
            startRename(session);
          }
        }}
        data-pdmux-session={session.name}
        data-pdmux-session-key={session.key}
        data-pdmux-item="session"
        data-pdmux-selected={session.selected ? "true" : "false"}
      >
        <Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span class="flex min-w-0 flex-1 flex-col" data-pdmux-session-text>
          <span class={["truncate text-ui", session.selected || waiting || session.pane ? "font-medium" : ""]} title={session.name} data-pdmux-session-name>{session.name}</span>
          {#if waiting}
            <span class="text-muted-foreground truncate text-2xs" data-pdmux-session-meta>
              {session.hostName} · {i18n.t.pdmux.pane.phase.needs}{session.activity?.age.known ? ` ${age(session.activity.age)}` : ""}
            </span>
          {/if}
        </span>
        {#if !waiting}{@render statusMark(session)}{:else if session.pane}{@render statusMark({ ...session, activity: null })}{/if}
      </button>
      {#if session.online}
        <!-- Over the row's end, on the row's own background, so the marks it covers while shown
             cost no width when it is not. -->
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant="ghost"
                size="icon-sm"
                class={[
                  "absolute end-1 top-1/2 size-6 -translate-y-1/2 pointer-coarse:size-11",
                  session.selected ? "bg-state-selected" : "bg-sidebar group-hover/row:bg-state-hover",
                  REVEAL,
                ]}
                aria-label={fmt(copy.list.sessionMenu, { session: session.name })}
                data-pdmux-session-menu={session.name}
              >
                <EllipsisIcon class="size-4" aria-hidden="true" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content side="right" align="start" class="w-56" data-testid="session-menu">
            {#if canRename(session.slot)}
              <DropdownMenu.Item onSelect={() => startRename(session)} data-testid="session-menu-rename">
                <PencilIcon aria-hidden="true" />{i18n.t.sessionRename.title}<DropdownMenu.Shortcut>F2</DropdownMenu.Shortcut>
              </DropdownMenu.Item>
            {/if}
            <DropdownMenu.Item onSelect={() => void revealSession(shell, session.slot, false)} data-testid="session-menu-open">
              {#if session.pane}
                <LocateIcon aria-hidden="true" />{fmt(copy.list.goToPane, { n: session.pane })}
              {:else}
                <SquarePlusIcon aria-hidden="true" />{copy.list.openInPane}
              {/if}
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => void showOutput(session)} data-testid="session-menu-output">
              <ScrollTextIcon aria-hidden="true" />{i18n.t.pdmux.pane.history}
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => window.open(terminalWindowUrl(session.slot), "_blank", "noopener")} data-testid="session-menu-window">
              <ExternalLinkIcon aria-hidden="true" />{i18n.t.pdmux.pane.detach}
            </DropdownMenu.Item>
            {#if canRename(session.slot)}
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                class="text-destructive focus:text-destructive"
                onSelect={() => {
                  terminating = session;
                  terminateOpen = true;
                }}
                data-testid="session-menu-terminate"
              >
                <XIcon aria-hidden="true" />{i18n.t.pdmux.pane.terminate}
              </DropdownMenu.Item>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet hostGroup(row: ShellHostRow, sessions: ListedSession[], index: number)}
  {@const host = row.host}
  {@const view = row.view}
  {@const state = host.state ?? "online"}
  {@const waitingHere = row.activity?.attention ?? 0}
  {@const items = view.vm ? powerItems(view.vm, canManage) : []}
  {@const cpu = row.resources.cpuPct}
  {@const mem = row.resources.memPct}
  <li
    class="pt-1"
    data-pdmux-host={host.id}
    data-pdmux-collapsed={row.collapsed ? "true" : "false"}
    data-pdmux-state={state}
  >
    <div class="group/row hover:bg-state-hover relative flex h-7 items-center rounded-md pointer-coarse:h-11">
      <button
        type="button"
        class="focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md ps-0 pe-1 text-start outline-none focus-visible:ring-2"
        aria-expanded={!row.collapsed}
        aria-label={[host.name, reachLabel(state), waitingHere > 0 ? fmt(copy.needsYou, { count: waitingHere }) : "", host.update?.label ?? "", host.power?.label ?? ""].filter(Boolean).join(" · ")}
        onclick={() => {
          onToggleCollapse(host.id);
          shell.pickHost(host.id);
        }}
        data-pdmux-fold
        data-pdmux-item="host"
      >
        <ChevronDownIcon class={["text-muted-foreground size-3.5 shrink-0 transition-transform", row.collapsed ? "-rotate-90" : ""]} aria-hidden="true" />
        <ReachDot {state} label={reachLabel(state)} class="size-3.5" />
        <span class={["min-w-0 flex-auto truncate text-ui font-medium", state === "online" ? "text-foreground" : "text-muted-foreground"]} data-pdmux-name title={host.name}>{host.name}</span>
        {#if state === "offline"}
          {@const gone = disconnectedFor(view.lastSeenAt, shell.feed.now)}
          <!-- Quiet words where an online host has its load bars: how long, not a colour. -->
          <span class="text-muted-foreground shrink-0 text-2xs whitespace-nowrap" data-pdmux-disconnected={gone ? "since" : "never"}>
            {disconnectedWords(view.lastSeenAt, shell.feed.now, { disconnected: copy.list.disconnected, never: copy.list.neverConnected, days: copy.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes })}
          </span>
        {/if}
        {#if waitingHere > 0}
          <AttentionCount count={waitingHere} data-pdmux-needs={waitingHere} />
        {/if}
        {#if host.update?.kind === "busy"}
          <!-- Only an update in flight is the row's: an offer is the home page's "needs you", the
               host's ⋯ menu and its page, and on the row it cost the name four letters (2026-12 review). -->
          <span class="inline-flex shrink-0 [&>svg]:size-3.5" title={host.update.label} data-pdmux-update={host.update.kind}>
            <CircleArrowUpIcon class="text-muted-foreground motion-safe:animate-pulse" aria-hidden="true" />
          </span>
        {/if}
        {#if host.power}
          <span class="inline-flex shrink-0 [&>svg]:size-3.5" title={host.power.label} data-pdmux-power={host.power.kind}>
            {#if host.power.kind === "error"}
              <TriangleAlertIcon class="text-status-danger" aria-hidden="true" />
            {:else if host.power.kind === "asleep"}
              <MoonIcon class="text-muted-foreground" aria-hidden="true" />
            {:else}
              <PowerIcon class="text-muted-foreground" aria-hidden="true" />
            {/if}
          </span>
        {/if}
        {#if state === "online" && (cpu != null || mem != null)}
          <!-- Two 28×4 bars: the load, at a glance. The numbers are the host page's and the title's. -->
          <!-- The bars give way first: their shrink weight (100 × 28px) outruns the name's (1 × its
               width), so the name keeps its letters until the bars are gone. -->
          <span class="flex w-7 min-w-0 shrink-[100] flex-col gap-0.5 overflow-hidden" title={fmt(copy.list.usage, { cpu: pctWords(cpu), mem: pctWords(mem) })} data-pdmux-load>
            <span class="sr-only">{fmt(copy.list.usage, { cpu: pctWords(cpu), mem: pctWords(mem) })}</span>
            {#each [cpu, mem] as pct, bar (bar)}
              <span class="bg-track block h-1 w-full overflow-hidden rounded-full" aria-hidden="true">
                <span class={["block h-full rounded-full", barTone(pct)]} style={`width:${Math.max(0, Math.min(100, pct ?? 0))}%`}></span>
              </span>
            {/each}
          </span>
        {/if}
      </button>

      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class={`size-7 shrink-0 pointer-coarse:size-11 ${REVEAL}`}
              aria-label={fmt(copy.hostMenu, { host: host.name })}
              data-pdmux-host-menu
            >
              <EllipsisIcon class="size-4" aria-hidden="true" />
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content side="right" align="start" class="w-56" data-testid="host-menu">
          <DropdownMenu.Item onSelect={() => void goto(`/hosts/${host.id}`)} data-testid="host-menu-settings">
            <SettingsIcon aria-hidden="true" />{copy.hostSettings}
          </DropdownMenu.Item>
          {#if canManage && host.update && host.update.kind !== "busy"}
            <DropdownMenu.Item
              onSelect={() => {
                const anchor = hostMenuTrigger(host.id);
                if (anchor) onUpdateAgent(host.id, anchor);
              }}
              data-testid="host-menu-update"
            >
              <CircleArrowUpIcon aria-hidden="true" />{copy.updateAgent}
            </DropdownMenu.Item>
          {/if}
          {#if items.length > 0}
            <DropdownMenu.Separator />
            {#each items as item (item.action)}
              {@const PowerGlyph = POWER_ICONS[item.label] ?? PowerIcon}
              <DropdownMenu.Item
                class={item.kind === "danger" ? "text-destructive focus:text-destructive" : ""}
                onSelect={() => power.choose(view as HostView, item)}
                data-pdmux-vm-action={item.action}
              >
                <PowerGlyph aria-hidden="true" />{i18n.t.vm.action[item.label]}
              </DropdownMenu.Item>
            {/each}
          {/if}
          {#if row.services.length > 0}
            <DropdownMenu.Separator />
            {#each row.services as service (service.id)}
              <DropdownMenu.Item onSelect={() => window.open(service.url, "_blank", "noopener")} data-testid="host-menu-service">
                <ExternalLinkIcon aria-hidden="true" />{fmt(copy.openService, { name: service.label })}
              </DropdownMenu.Item>
            {/each}
          {/if}
          {#if rows.length > 1}
            <DropdownMenu.Separator />
            <DropdownMenu.Item disabled={index === 0} onSelect={() => onMove(index, index - 1)} data-testid="host-menu-up">
              <ArrowUpIcon aria-hidden="true" />{copy.moveUp}
            </DropdownMenu.Item>
            <DropdownMenu.Item disabled={index === rows.length - 1} onSelect={() => onMove(index, index + 1)} data-testid="host-menu-down">
              <ArrowDownIcon aria-hidden="true" />{copy.moveDown}
            </DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>

    {#if !row.collapsed || filtering}
      <ul class="flex flex-col gap-0.5" aria-label={fmt(copy.sessionsOf, { host: host.name })} data-pdmux-sessions={host.id}>
        {#each sessions as session (session.key)}
          <li>{@render sessionRow(session, false)}</li>
        {:else}
          <!-- An offline host's head already says it is gone; "no sessions" under it would be a
               second row saying nothing it can know (2026-12 review, d). -->
          {#if !filtering && state !== "offline"}
            <li class="text-muted-foreground flex h-7.5 items-center ps-10.5 text-2xs" data-pdmux-empty="sessions">{copy.noSessions}</li>
          {/if}
        {/each}
      </ul>
    {/if}
  </li>
{/snippet}
