<script lang="ts">
  import { IdentityIcon } from "@pdmux/ui";
  /**
   * The terminal page's list column at desktop widths (2026-12 redesign, B): find a session, the
   * sessions that need a person, then each host with its load and the rest of its sessions.
   *
   * ⚠ IT REPLACES THE HOST TREE AND THE HOST PANEL AT THIS WIDTH. The tree drew a host as a menu row
   * and its sessions as a sub-list under a fold, and a panel at the foot held the selected host's
   * numbers; finding a session meant knowing its host first. Here the sessions are the rows, the
   * host is a 28px head with two bars (CPU and memory), and everything else about a host is one
   * click away on its page (`⋯`, then settings). A phone has no column: its hosts tab opens
   * `/hosts`, and its sessions are in the session sheet.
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
  import { page } from "$app/state";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import CircleArrowUpIcon from "@lucide/svelte/icons/circle-arrow-up";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import ListFilterIcon from "@lucide/svelte/icons/list-filter";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import PowerIcon from "@lucide/svelte/icons/power";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PencilLineIcon from "@lucide/svelte/icons/pencil-line";
  import ChatCount from "#lib/chat/components/chat-count.svelte";
  import { chatMark } from "#lib/chat/notice-model.js";
  import { chatButtonName } from "#lib/chat/notice-words.js";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { joinIsolated, openTarget, sessionRun, type RelativeAge, type SessionRun } from "@pdmux/core";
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
  import { foldNeverConnected, sessionListGroups, type ListedSession } from "../session-list.js";
  import { standing } from "#lib/hosts/host-filters.js";
  import { hostStandingWords } from "#lib/hosts/standing-words.js";
  import NeverConnectedFold from "./never-connected-fold.svelte";
  import { canRename } from "../session-rename.js";
  import SessionTerminateDialog from "./session-terminate-dialog.svelte";
  import SessionRenameForm from "./session-rename-form.svelte";
  import SessionRowMenu from "./session-row-menu.svelte";
  import SignInNotice from "#lib/desktop/sign-in-notice.svelte";
  import AllNotesLink from "#lib/notes/components/all-notes-link.svelte";
  import { CONVERSATIONS_PATH, NOTES_PATH } from "../shell-paths.js";
  import { SessionRowActions } from "./session-row-actions.svelte.js";
  import HostIdentity from "#lib/dashboard/components/host-identity.svelte";
  import { barTone, pctWords } from "../load-bar";
  import { disconnectedParts } from "../disconnected.js";
  import { sessionPhase } from "../session-phase.js";
  import { tick } from "svelte";
  import AttentionCount from "./attention-count.svelte";
  import { useHostEditor } from "#lib/hosts/host-editor.svelte.js";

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
  const hostEditor = useHostEditor();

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
  // Hosts that never connected are one row at the end, not a row each (2026-12 review, j).
  const hostGroups = $derived(foldNeverConnected(groups.hosts, (group) => standing(group.row.view) === "never"));

  const standingWords = (view: HostView): string => hostStandingWords(view, shell.feed.now, i18n.t);

  /** What a held row's run line says in full, each item isolated so one tag's direction cannot reorder the rest. */
  function runTitle(run: SessionRun): string {
    const words = fmt(run.dryRun ? i18n.t.pdmux.pane.runDry : i18n.t.pdmux.pane.run, { label: run.label });
    return run.tags.length > 0 ? joinIsolated([words, fmt(i18n.t.pdmux.pane.runTags, { tags: joinIsolated(run.tags, ", ") })], " · ") : joinIsolated([words], " · ");
  }

  function age(value: RelativeAge | undefined): string {
    if (!value?.known) return "";
    if (value.unit === "now") return i18n.t.overview.terminals.justNow;
    return fmt(value.unit === "hour" ? i18n.t.pdmux.pane.activity.hours : i18n.t.pdmux.pane.activity.minutes, { n: value.value });
  }


  const POWER_ICONS: Partial<Record<PowerItem["label"], LucideIcon>> = { hibernate: MoonIcon };

  // The row menu's handlers, shared with the phone's session sheet.
  const rowActions = new SessionRowActions(shell, () => i18n.t, () => false);

  /** On the page of every exchange no pane is on screen, so no row is the selected one. */
  const onNotes = $derived(page.url.pathname === NOTES_PATH || page.url.pathname === CONVERSATIONS_PATH);
  const chosen = (session: ListedSession): boolean => session.selected && !onNotes;

  // The focused pane's row is the one selected row; keep it in view on arrival and whenever focus
  // moves ("nearest": a row already on screen does not move).
  let listElement = $state<HTMLElement | null>(null);
  const selectedKey = $derived(
    [...groups.attention, ...groups.hosts.flatMap((group) => group.sessions)].find(chosen)?.key ?? null,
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
  // While the ⋯ is shown the mark at the row's end gives it its place, whole: a wider one would be cut in two.
  const YIELDS = [
    "pointer-fine:group-hover/row:[&>:last-child:not([data-pdmux-session-text])]:opacity-0",
    "pointer-fine:group-focus-within/row:[&>:last-child:not([data-pdmux-session-text])]:opacity-0",
    "pointer-fine:group-has-data-[state=open]/row:[&>:last-child:not([data-pdmux-session-text])]:opacity-0",
  ];
</script>

<aside
  class="bg-sidebar text-sidebar-foreground border-line-soft flex min-h-0 flex-col border-e"
  aria-label={copy.list.label}
  data-pdmux-sidebar
  data-pdmux-connection={connection}
  data-testid="shell-sidebar"
>
  <!-- On touch the search, the filter and the add button are 44px targets, as in the toolbar. -->
  <div class="flex h-10 shrink-0 items-center gap-1 px-2 pointer-coarse:h-12" data-testid="session-list-head">
    <label class="bg-surface-recess focus-within:ring-ring/50 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 focus-within:ring-2 pointer-coarse:h-11">
      <SearchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <input
        class="placeholder:text-muted-foreground min-w-0 flex-1 self-stretch bg-transparent text-ui outline-none"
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
          <Button {...props} variant={status ? "secondary" : "ghost"} size="icon-sm" class="pointer-coarse:size-11" title={manager.filter} aria-label={`${manager.filter}: ${filterLabel(status)}`} data-testid="session-list-filter">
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
      <Button variant="ghost" size="icon-sm" class="pointer-coarse:size-11" title={copy.addHost} aria-label={copy.addHost} onclick={onAddHost} data-testid="shell-hosts-add" data-pdmux-add-host>
        <PlusIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </div>

  <!-- Above the list and outside its scroll, which follows the selected session. -->
  <SignInNotice class="mx-2 mb-1" />

  <div bind:this={listElement} class="min-h-0 flex-1 overflow-y-auto px-2 pb-2 [scrollbar-gutter:stable] [scrollbar-width:thin]" data-testid="session-list-body" data-sidebar="content">
    {#if connection !== "online"}
      <!-- The rows below are the last answer, not a current one; this says why. -->
      <p class="border-status-danger text-status-danger my-1 rounded-md border px-2.5 py-1.5 text-xs" role="status" aria-live="polite" data-pdmux-sidebar-notice={connection}>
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
      {#each hostGroups.shown as group (group.hostId)}
        <!-- The index is the host's place in the user's order, which the move items change. -->
        {@render hostGroup(group.row, group.sessions, rows.indexOf(group.row))}
      {/each}
    </ul>
    {#if hostGroups.folded.length > 0}
      <NeverConnectedFold count={hostGroups.folded.length} class="mt-1 h-7.5 gap-1.5 ps-5 pe-2 text-2xs pointer-coarse:h-11" />
    {/if}
  </div>
  <!-- Fixed under the list, whatever its length: one place for every session's notes. It counts
       nothing: a note is for a session, and the numbers of a person are what a person must answer. -->
  <div class="border-line-soft shrink-0 border-t px-2 py-1" data-testid="session-list-foot">
    <AllNotesLink current={onNotes} class="h-7.5 rounded-md px-2 pointer-coarse:h-11" onclick={() => (shell.listFloating = false)} />
  </div>
</aside>

<SessionTerminateDialog bind:open={rowActions.terminateOpen} slot={rowActions.terminating?.slot ?? null} hostName={rowActions.terminating?.hostName} onTerminated={(slot) => shell.sessionTerminated(slot)} />

{#snippet statusMark(session: ListedSession, saysWaiting: boolean)}
  {@const activity = session.activity}
  {@const row = shell.inbox.of(session.slot)}
  {@const unseen = row ? row.notes + row.answers : 0}
  <!-- The number is mine, the same as at the pane's head; a row under "needs you" says the waiting already. -->
  {@const mark = saysWaiting ? { count: unseen, waiting: false } : chatMark(row)}
  {@const name = chatButtonName(chatMark(row), unseen, i18n.t.chatNotice)}
  {#if activity && activity.tone !== "free"}
    <span class="text-muted-foreground flex shrink-0 items-center gap-1 text-2xs tabular-nums" data-tone={activity.tone}>
      {#if activity.tone === "working"}
        <LoaderCircleIcon class="text-status-info size-3 motion-safe:animate-spin" aria-hidden="true" />
      {:else if activity.tone === "typing"}
        <!-- The pane's own mark for it: nothing runs, and a text somebody typed waits there. -->
        <PencilLineIcon class="size-3" aria-hidden="true" />
      {:else if activity.tone === "ready"}
        <CircleCheckIcon class="text-status-success size-3" aria-hidden="true" />
      {/if}
      <span class="sr-only" data-pdmux-phase-word>{i18n.t.pdmux.pane.phase[sessionPhase(activity)]}</span>
      <!-- Under a finger the actions keep their place at the row's end: beside unread notes the time gives way to the name. -->
      <span class={{ "pointer-coarse:hidden": session.online && mark.count > 0 }}>{age(activity.age)}</span>
    </span>
  {/if}
  {#if mark.count > 0}
    <span class="text-foreground flex shrink-0 items-center" title={name} data-pdmux-chat-unread={mark.count}>
      <ChatCount count={mark.count} waiting={mark.waiting} />
      <span class="sr-only">{name}</span>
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
  {@const run = session.run ? sessionRun({ run: session.run }) : null}
  {@const rowClass = [
    "group/row relative flex w-full items-center rounded-md",
    waiting ? "min-h-11" : ROW,
    chosen(session) ? "bg-state-selected" : "hover:bg-state-hover",
  ]}
  {#if rowActions.renaming === session.key}
    <SessionRenameForm {session} actions={rowActions} class={[...rowClass, "gap-2 ps-5 pe-1"]} noteClass="ps-10.5 pe-2 text-2xs" />
  {:else}
    <div class={rowClass}>
      <!-- A button: an `<a>` without an address is not reachable by keyboard. F2 renames, as a file list does. -->
      <button
        type="button"
        class={["focus-visible:ring-ring/50 flex h-full min-h-[inherit] w-full items-center gap-2 rounded-md ps-5 pe-2 text-start outline-none focus-visible:ring-2", waiting ? "py-1" : "", session.online ? "pointer-coarse:pe-12" : "", session.online && YIELDS]}
        aria-current={chosen(session) ? "true" : undefined}
        onclick={() => void revealSession(shell, session.slot, false)}
        onkeydown={(event) => {
          if (event.key === "F2" && session.online && canRename(session.slot)) {
            event.preventDefault();
            rowActions.startRename(session);
          }
        }}
        data-pdmux-session={session.name}
        data-pdmux-session-key={session.key}
        data-pdmux-item="session"
        data-pdmux-selected={chosen(session) ? "true" : "false"}
      >
        <IdentityIcon icon={session.icon ?? "terminal"} class="text-muted-foreground size-4 shrink-0" />
        <span class="flex min-w-0 flex-1 flex-col" data-pdmux-session-text>
          <span class="flex min-w-0 items-center gap-1.5">
            <span class={["min-w-0 truncate text-ui", chosen(session) || waiting || session.pane ? "font-medium" : ""]} title={session.name} data-pdmux-session-name>{session.name}</span>
            {#if run}
              <!-- A label, not a control, on the name's own line: the row keeps the height it has without a run, so the list does not move when a run takes or lets go. -->
              <span class="text-muted-foreground flex max-w-[45%] min-w-0 shrink-0 items-center gap-1 text-2xs" title={runTitle(run)} data-pdmux-session-run>
                <WorkflowIcon class="size-3 shrink-0" aria-hidden="true" />
                <span class="truncate">{#each [run.label, ...run.tags] as item, at (at)}{#if at > 0}{" · "}{/if}<bdi>{item}</bdi>{/each}</span>
              </span>
            {/if}
          </span>
          {#if waiting}
            <span class="text-muted-foreground truncate text-2xs" data-pdmux-session-meta>
              {session.hostName} · {i18n.t.pdmux.pane.phase.needs}{session.activity?.age.known ? ` ${age(session.activity.age)}` : ""}
            </span>
          {/if}
        </span>
        <!-- A row that waits for a person says so under its name; its notes and its pane are said here. -->
        {@render statusMark(waiting ? { ...session, activity: null } : session, waiting)}
      </button>
      {#if session.online}
        <!-- Over the row's end, so what it covers while shown costs no width when it is not. The state
             colours are see-through: they are laid over the list's own colour, or a long name shows
             between the dots. Under a finger it is always shown: the row ends before it there. -->
        <span
          class={[
            "bg-sidebar absolute end-1 top-1/2 flex -translate-y-1/2 rounded-md bg-linear-to-r has-data-[state=open]:opacity-100",
            chosen(session) ? "from-state-selected to-state-selected" : "group-hover/row:from-state-hover group-hover/row:to-state-hover",
            REVEAL,
          ]}
        >
          <SessionRowMenu {session} actions={rowActions} />
        </span>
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
        aria-label={[host.name, standingWords(view), waitingHere > 0 ? fmt(copy.needsYou, { count: waitingHere }) : "", host.update?.label ?? "", host.power?.label ?? ""].filter(Boolean).join(" · ")}
        onclick={() => {
          onToggleCollapse(host.id);
        }}
        data-pdmux-fold
        data-pdmux-item="host"
      >
        <ChevronDownIcon class={["text-muted-foreground size-3.5 shrink-0 transition-transform", row.collapsed ? "-rotate-90" : ""]} aria-hidden="true" />
        <HostIdentity host={view} {state} label={standingWords(view)} />
        <span class={["min-w-0 flex-auto truncate text-ui font-medium", state === "online" ? "text-foreground" : "text-muted-foreground"]} data-pdmux-name title={host.name}>{host.name}</span>
        {#if state === "offline"}
          {@const gone = disconnectedParts(view.lastSeenAt, shell.feed.now, { disconnected: copy.list.disconnected, never: copy.list.neverConnected, days: copy.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes })}
          <!-- Quiet words where an online host has its load bars: how long, not a colour. The name comes
               first here too: the word takes what the name leaves, and goes whole when that is too
               little (behind the empty first item it wraps to a second line, which is cut off). How
               long stays; the ring and the button's name still say what it is. -->
          <span class="text-muted-foreground contents text-2xs whitespace-nowrap" data-pdmux-disconnected={gone.age ? "since" : "never"}>
            <span class="flex h-[1lh] min-w-0 shrink-[9999] flex-wrap content-start overflow-hidden" data-pdmux-gone-word><span class="h-full w-0"></span><span>{gone.word}</span></span>
            {#if gone.age}<span class="-ms-0.5 shrink-0" data-pdmux-gone-age>{gone.age}</span>{/if}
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
          {#if canManage && hostEditor}
            <!-- The same edit panel the hosts page opens (contract §6 rule 4). -->
            <DropdownMenu.Item onSelect={() => hostEditor.edit(host.id)} data-testid="host-menu-edit">
              <PencilIcon aria-hidden="true" />{i18n.t.dash.hosts.edit}
            </DropdownMenu.Item>
          {/if}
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
                variant={item.kind === "danger" ? "destructive" : "default"}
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
              {@const url = openTarget({ value: service.url })}
              <DropdownMenu.Item disabled={url === null} onSelect={() => { if (url) window.open(url, "_blank", "noopener"); }} data-testid="host-menu-service">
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
