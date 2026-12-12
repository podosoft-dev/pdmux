<script lang="ts">
  /**
   * The shell's column: the product, its primary menu and the fleet, on shadcn's Sidebar.
   *
   * ⚠ ONE ROW, ONE LINE, ONE TYPE SIZE (2026-12-10 review). The column used to stack host
   * cards — a name, a meta line, resource bars and usage gauges — under a menu of 32px rows,
   * so two kinds of thing read at two sizes and the fleet pushed the menu out of sight. A host
   * is now a menu row like any other: its state as the icon, its name, what needs a person as
   * a badge, and everything else behind `⋯`. The numbers live on the overview (`/`).
   *
   * ⚠ THE CONTEXT, NOT THE PROVIDER. `Sidebar.MenuButton` reads the sidebar context, and
   * `Sidebar.Provider` is what usually sets it — but the Provider also binds Ctrl/⌘+B on the
   * window to toggle the sidebar, and Ctrl+B is the multiplexer prefix every terminal on this
   * page is typed into. So the context is set here and the Provider is not used; the column's
   * width and collapse stay the shell's (`--pdmux-left`, `data-sidebar`).
   */
  import type { Snippet } from "svelte";
  import type { LucideIcon } from "@lucide/svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { MediaQuery } from "svelte/reactivity";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import CircleArrowUpIcon from "@lucide/svelte/icons/circle-arrow-up";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import PowerIcon from "@lucide/svelte/icons/power";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { SHELL_STACK_MAX_WIDTH } from "@pdmux/core";
  import type { Translate } from "@pdmux/ui";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import { setSidebar } from "#lib/components/ui/sidebar/context.svelte.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import ApprovalInbox from "#lib/workflows/components/approval-inbox.svelte";
  import { powerItems, type PowerItem } from "#lib/vm/power.js";
  import type { VmPowerController } from "#lib/vm/power-controller.svelte.js";
  import type { HostView } from "../types.js";
  import type { ShellHostRow } from "../host-rows.svelte.js";
  import { useShellState } from "../shell-state.svelte.js";
  import { DASHBOARD_PATH, TERMINALS_PATH } from "../shell-paths.js";
  import { revealSession } from "../reveal-session.js";
  import { managedSessions, type ManagedSession } from "../session-manager.js";
  import ReachDot from "./reach-dot.svelte";
  import HostPanel from "./host-panel.svelte";
  import { panelHostId } from "../host-panel.js";
  import AttentionCount from "./attention-count.svelte";
  import { navColumns, type NavColumns } from "../nav-columns";
  import { MORE_BELOW, watchMoreBelow } from "../more-below.js";
  import { ATTENTION_FILL } from "../attention";
  import { sessionPhase } from "../session-phase.js";

  let {
    rows,
    chrome,
    workflows,
    connection,
    canManage,
    power,
    t,
    onAddHost,
    onUpdateAgent,
    onToggleCollapse,
    onMove,
    footer,
    places = true,
  }: {
    rows: readonly ShellHostRow[];
    /** True on a phone only: the column's head, menu and foot; at desktop widths the rail has them. */
    chrome: boolean;
    /** False in the desktop shell, whose local API has no workflow list (docs/WORKFLOWS.md §1). */
    workflows: boolean;
    connection: "online" | "reconnecting" | "offline";
    canManage: boolean;
    power: VmPowerController;
    t: Translate;
    /** Absent = no `+` on the host group (a viewer who cannot change the fleet). */
    onAddHost?: () => void;
    onUpdateAgent: (hostId: string, anchor: HTMLElement) => void;
    onToggleCollapse: (hostId: string) => void;
    onMove: (from: number, to: number) => void;
    footer?: Snippet;
    /**
     * The column's menu of places. False when the phone's tab bar holds them (2026-12 redesign):
     * the Hosts tab is then the hosts, not a second copy of the tabs above them.
     */
    places?: boolean;
  } = $props();

  setSidebar({ open: () => true, setOpen: () => {} });

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  const settings = useSettings();
  const shell = useShellState();
  const approvals = useWorkflowApprovals();
  const waiting = $derived(approvals?.items.length ?? 0);
  const path = $derived(page.url.pathname);
  const stacked = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`);
  /** The host the panel shows: the focused pane's, unless one was clicked here since. */
  const selectedId = $derived(panelHostId(shell.hostPick, shell.layout));
  const selectedRow = $derived(rows.find((row) => row.host.id === selectedId) ?? null);

  type Entry = {
    id: "dashboard" | "terminals" | "workflows" | "sessions" | "hosts" | "settings";
    label: string;
    icon: LucideIcon;
    href?: string;
    current?: boolean;
    count?: number;
    onSelect?: () => void;
  };

  const entries = $derived.by((): Entry[] => [
    { id: "dashboard", label: copy.dashboard, icon: LayoutDashboardIcon, href: DASHBOARD_PATH, current: path === DASHBOARD_PATH },
    { id: "terminals", label: copy.terminals, icon: SquareTerminalIcon, href: TERMINALS_PATH, current: path === TERMINALS_PATH },
    ...(workflows
      ? [{ id: "workflows" as const, label: copy.workflows, icon: WorkflowIcon, href: "/workflows", current: path === "/workflows" || path.startsWith("/workflows/"), count: waiting }]
      : []),
    { id: "sessions", label: copy.sessions, icon: TerminalIcon, onSelect: () => (shell.sessionsOpen = true) },
    // A link, so it can be opened in a new tab; the shell turns it into the settings dialog's
    // hosts tab (`settingsLocation`) instead of navigating away from the terminals.
    { id: "hosts", label: copy.hosts, icon: ServerIcon, href: "/hosts" },
    { id: "settings", label: copy.settings, icon: SettingsIcon, onSelect: () => settings?.show() },
  ]);

  /** Every session of every host, worked out once per tick rather than once per row. */
  const sessionsByHost = $derived.by(() => {
    const byHost = new Map<string, ManagedSession[]>();
    for (const session of managedSessions(rows.map((row) => row.view), "", "", shell.feed.now)) {
      const list = byHost.get(session.hostId) ?? [];
      list.push(session);
      byHost.set(session.hostId, list);
    }
    for (const list of byHost.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    return byHost;
  });

  const reachLabel = (state: "online" | "offline" | "unknown"): string =>
    state === "offline" ? t("pdmux.host.stopped", "stopped") : state === "unknown" ? t("pdmux.host.unknown", "unknown") : t("pdmux.host.online", "online");

  /** Tones worth a word in a 260px row; a plain shell or an unreported one says nothing. */
  // The content region's scrollbar gutter, for the inset above. A resize is the only thing
  // that changes it (a different zoom, a different screen).
  let content = $state<HTMLElement | null>(null);
  let gutter = $state(0);
  /**
   * How tall the region must be to show the menu and the first host whole: the first host row's
   * bottom, measured from the region's top. It is the region's flex basis, and the host panel
   * below shrinks ten thousand times faster, so on a short column the panel gives up its body before
   * the list loses its first row (2026-12-10: at 320×568 the open panel and a six-row menu left
   * no host row at all). It depends on the region's width, never its height, so it cannot loop.
   */
  let listMin = $state(0);
  $effect(() => {
    const element = content;
    if (!element) return;
    void rows.length;
    void chrome;
    const measure = (): void => {
      gutter = element.offsetWidth - element.clientWidth;
      const top = element.getBoundingClientRect().top - element.scrollTop;
      const first = element.querySelector("[data-pdmux-item='host'], [data-pdmux-empty='hosts']") ?? element.querySelector("[data-testid='shell-hosts-label']");
      listMin = first ? Math.ceil(first.getBoundingClientRect().bottom - top) : 0;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    measure();
    return () => observer.disconnect();
  });

  // The list fades while more is below (`more-below.ts`), as the host panel's body does.
  $effect(() => {
    if (!content) return;
    return watchMoreBelow(content);
  });

  /**
   * The main menu's columns, from its labels (TC-PDWEB-069, `nav-columns.ts`). Each entry's whole
   * width is the label's start in its row, the label untruncated and the row's end padding: it does
   * not depend on the column it is in, so choosing a column count cannot change it (no loop). A
   * label's box changes with the language and the font, so the labels are observed with the menu.
   */
  let menu = $state<HTMLElement | null>(null);
  let columns = $state<NavColumns>(2);
  let measured = $state(false);
  $effect(() => {
    const element = menu;
    if (!element) return;
    void entries.map((entry) => entry.label).join();
    const measure = (): void => {
      const needs = [...element.querySelectorAll<HTMLElement>("[data-pdmux-item='nav']")].map((row) => {
        const label = row.querySelector<HTMLElement>("[data-pdmux-nav-label]");
        if (!label) return 0;
        const box = label.getBoundingClientRect();
        return Math.ceil(box.left - row.getBoundingClientRect().left + Math.max(box.width, label.scrollWidth) + parseFloat(getComputedStyle(row).paddingRight));
      });
      const list = element.firstElementChild;
      columns = navColumns(needs, element.clientWidth, list ? parseFloat(getComputedStyle(list).columnGap) || 0 : 0);
      measured = true;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const label of element.querySelectorAll("[data-pdmux-nav-label]")) observer.observe(label);
    measure();
    void document.fonts?.ready.then(measure);
    return () => observer.disconnect();
  });

  const countWords = (count: number): string => fmt(i18n.t.workflows.approval.inboxCount, { count });
  // The count is drawn before the label (on the icon) and spoken after it, joined as a host row's parts are.
  const nameOf = (entry: Entry): string | undefined => (entry.count ? `${entry.label} · ${countWords(entry.count)}` : undefined);

  const SPOKEN = new Set(["attention", "working", "ready", "typing", "ai", "program"]);

  function hostMenuTrigger(hostId: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(`[data-pdmux-host='${CSS.escape(hostId)}'] [data-pdmux-host-menu]`);
  }

  const POWER_ICONS: Partial<Record<PowerItem["label"], LucideIcon>> = { hibernate: MoonIcon };

  // Touch gets 44px rows and a 44px `⋯`; a fine pointer keeps shadcn's 32px rows.
  const ROW = "pointer-coarse:h-11";
  // `w-full`: the sub button is a `<button>` here (keyboard reach), and a button sizes to its
  // content even as a flex box (the badge glued to the name, the hover short) and centres its text.
  // A row's marks: a box of their own so the `title` has something to hover (a `contents` box
  // has none), with the icon at the size shadcn gives a direct child.
  const MARK = "inline-flex shrink-0 [&>svg]:size-4";
  // The open menu's trigger stays drawn: shadcn keeps it with `data-open:`, which bits-ui does
  // not set (it sets `data-state="open"`), so the `⋯` vanished as the pointer moved onto the menu.
  const SUB_ROW = "w-full text-start pointer-coarse:h-11";
  // shadcn widens a small action's hit area with an `after:-inset-2` below `md`. These are
  // already 44px under a finger, on 44px rows, so the extension only reached 8px into the
  // neighbours: a tap on the bottom of a host row opened the next row's menu (measured).
  const COARSE_ACTION = "pointer-coarse:size-11 pointer-coarse:after:hidden";
</script>

<aside
  class="bg-sidebar text-sidebar-foreground border-sidebar-border flex min-h-0 flex-col border-e"
  data-pdmux-sidebar
  data-pdmux-connection={connection}
  data-testid="shell-sidebar"
>
  <Sidebar.Root collapsible="none" class="h-full min-h-0 w-full bg-transparent">
    {#if chrome}
    <Sidebar.Header class="gap-1 pb-0" data-testid="shell-sidebar-head">
      <div class="flex h-9 items-center gap-2" data-testid="shell-brand">
        <a
          href="/"
          class="focus-visible:ring-ring/50 flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-sm font-semibold outline-none focus-visible:ring-3"
          aria-label={copy.home}
          data-testid="shell-brand-home"
        >
          <!-- The favicon IS the product mark; a decorative copy, since the link names itself. -->
          <img src="/favicon.svg" alt="" width="24" height="24" class="dark:ring-sidebar-border size-6 shrink-0 rounded-md dark:ring-1" />
          <!-- A proper noun, like the version line in the avatar menu: nothing to translate. -->
          <span class="truncate">PDMux</span>
        </a>
        <div class="ms-auto flex items-center"><ApprovalInbox align="start" /></div>
      </div>
    </Sidebar.Header>
    {/if}

    <!--
      The column's own scrollbar takes room (TC-PDUI-121): an overlay bar lies over the
      rows' `⋯`, and a fleet that overflows has to read as one that scrolls. shadcn's
      `no-scrollbar` names no utility here, and Chromium hides an `auto` bar headless
      (0px, measured 2026-12-10), so the gutter is reserved, thin.

      ⚠ A RESERVED GUTTER MAKES THE RIGHT INSET WIDER THAN THE LEFT (8px + ~10px against
      8px), so the groups give the gutter back from their right padding (`--pdmux-inset`)
      and the `+` follows. The width is the platform's, so it is measured, as the package
      column does: 10px on Chromium/Linux, 11px on Mac Chrome, 0 for an overlay bar.
    -->
    <Sidebar.Content
      bind:ref={content}
      class={`gap-0 [scrollbar-gutter:stable] [scrollbar-width:thin] ${MORE_BELOW}`}
      style={`--pdmux-inset:${Math.max(0, 8 - gutter)}px;${listMin ? `flex:1 1 ${listMin}px` : ""}`}
    >
      {#if chrome && places}
      <Sidebar.Group class="pe-(--pdmux-inset) pb-0">
        <!--
          ⚠ TWO COLUMNS, ON EVERY SCREEN (2026-12-10, the fourth sidebar review). Six rows of menu
          took 284px on a phone, so the servers tab showed the menu and the host panel and no host
          at all. Three rows of two keep the same entries, icons and words at both densities (32px
          rows, 44px under a finger). A column is as wide as its widest entry (`max-content`) and they
          share what is left, so no label is cut. It is one column only when the labels say so
          (`columns`, measured above); before that first measure the halves truncate rather than
          overflow.
        -->
        <nav bind:this={menu} aria-label={copy.label} data-testid="shell-nav" data-pdmux-columns={columns}>
          <Sidebar.Menu
            class={[
              "grid gap-1",
              columns === 1 ? "grid-cols-1" : measured ? "grid-cols-[repeat(2,minmax(max-content,1fr))]" : "grid-cols-2"
            ]}
          >
            {#each entries as entry (entry.id)}
              <Sidebar.MenuItem>
                {#if entry.href}
                  <Sidebar.MenuButton isActive={entry.current} class={ROW}>
                    {#snippet child({ props })}
                      <a href={entry.href} {...props} aria-current={entry.current ? "page" : undefined} aria-label={nameOf(entry)} data-testid={`shell-nav-${entry.id}`} data-pdmux-item="nav">
                        {@render body(entry)}
                      </a>
                    {/snippet}
                  </Sidebar.MenuButton>
                {:else}
                  <Sidebar.MenuButton class={ROW} onclick={entry.onSelect} aria-label={nameOf(entry)} data-testid={`shell-nav-${entry.id}`} data-pdmux-item="nav">
                    {@render body(entry)}
                  </Sidebar.MenuButton>
                {/if}
              </Sidebar.MenuItem>
            {/each}
          </Sidebar.Menu>
        </nav>
      </Sidebar.Group>
      {/if}

      <Sidebar.Group class="pe-(--pdmux-inset)" data-testid="shell-hosts">
        <Sidebar.GroupLabel class="gap-1.5" data-testid="shell-hosts-label">
          <h2>{copy.hosts}</h2>
          <span class="tabular-nums" aria-hidden="true" data-testid="shell-hosts-count">{rows.length}</span>
          <span class="sr-only">{fmt(copy.hostCount, { count: rows.length })}</span>
        </Sidebar.GroupLabel>
        {#if onAddHost}
          <Sidebar.GroupAction
            class={`right-[calc(var(--pdmux-inset)+0.375rem)] ${COARSE_ACTION} pointer-coarse:top-1 pointer-coarse:right-(--pdmux-inset)`}
            title={copy.addHost}
            aria-label={copy.addHost}
            onclick={onAddHost}
            data-testid="shell-hosts-add"
            data-pdmux-add-host
          >
            <PlusIcon aria-hidden="true" />
          </Sidebar.GroupAction>
        {/if}
        <Sidebar.GroupContent>
          {#if connection !== "online"}
            <!-- The rows below are the last answer, not a current one: each reads as unknown
                 meanwhile (the layout passes them so), and this says why. -->
            <p class="border-destructive text-destructive mx-2 my-1 rounded-md border px-2.5 py-1.5 text-xs" role="status" aria-live="polite" data-pdmux-sidebar-notice={connection}>
              {t("pdmux.sidebar.connectionLost", "Server connection lost — status unknown")}
            </p>
          {/if}
          {#if rows.length === 0}
            <p class="text-muted-foreground px-2 py-1.5 text-sm" data-pdmux-empty="hosts">{t("pdmux.sidebar.empty", "No hosts registered yet.")}</p>
          {/if}
          <Sidebar.Menu>
            {#each rows as row, index (row.host.id)}
              {@render hostRow(row, index)}
            {/each}
          </Sidebar.Menu>
        </Sidebar.GroupContent>
      </Sidebar.Group>
    </Sidebar.Content>

    <HostPanel row={selectedRow} open={shell.layout.hostPanelOpen} {t} onToggle={() => shell.toggleHostPanel()} {onUpdateAgent} />

    {#if footer && chrome}
      <Sidebar.Footer class="border-sidebar-border border-t" data-pdmux-sidebar-foot>{@render footer()}</Sidebar.Footer>
    {/if}
  </Sidebar.Root>
</aside>

{#snippet body(entry: Entry)}
  <!--
    ⚠ THE COUNT SITS ON THE ICON, NOT IN THE ROW (2026-12-10). In the row it was part of the width
    the columns are sized by, so a "99+" decided whether the menu had one column or two. Over the
    icon's top-right corner it takes no width; it ends 2px before the label (icon 16 + gap 8, the
    badge's end 6px past the icon), so it never covers a word. 16px, without the Badge's transparent
    border: with it, a "99+" (28.5px) started outside the row, which clips. The same number the
    inbox badge shows, from the same list.
  -->
  <span class="relative flex shrink-0">
    <entry.icon class="text-muted-foreground size-4" aria-hidden="true" />
    {#if entry.count}
      <AttentionCount
        count={entry.count}
        label={countWords(entry.count)}
        class="pointer-events-none absolute -end-1.5 -top-1.5 h-4 min-w-4 border-0 px-0.5"
        data-testid="shell-nav-count"
      />
    {/if}
  </span>
  <span class="min-w-0 truncate" data-pdmux-nav-label>{entry.label}</span>
{/snippet}

{#snippet sessionBody(session: ManagedSession)}
  {@const tone = session.activity?.tone ?? null}
  <span class="min-w-0 flex-1 truncate" title={session.name}>{session.name}</span>
  {#if tone && SPOKEN.has(tone)}
    <Badge
      variant={tone === "attention" ? "default" : "outline"}
      class={`h-5 shrink-0 px-1.5 ${tone === "attention" ? ATTENTION_FILL : "text-muted-foreground"}`}
      data-tone={tone}
    >{i18n.t.pdmux.pane.phase[sessionPhase({ tone })]}</Badge>
  {/if}
{/snippet}

{#snippet hostRow(row: ShellHostRow, index: number)}
  {@const host = row.host}
  {@const view = row.view}
  {@const state = host.state ?? "online"}
  {@const sessions = sessionsByHost.get(host.id) ?? []}
  {@const waitingHere = row.activity?.attention ?? 0}
  {@const items = view.vm ? powerItems(view.vm, canManage) : []}
  <!-- The root lends its props to the `<li>`: a wrapping `<div>` would sit inside the `<ul>`. -->
  {@const selected = host.id === selectedId}
  <!-- A click both folds the row (as before) and shows the host in the panel below. -->
  <Collapsible.Root
    open={!row.collapsed}
    onOpenChange={() => {
      onToggleCollapse(host.id);
      shell.pickHost(host.id);
    }}
  >
    {#snippet child({ props: collapsible })}
    <!-- The chosen host is marked by a bar in the row's left margin, where only marks about the
         whole row live: not the current page's fill, which would say "you are here". -->
    <Sidebar.MenuItem
      {...collapsible}
      class={selected ? "before:bg-sidebar-primary before:absolute before:top-2 before:-start-1.5 before:h-4 before:w-0.5 before:rounded-full pointer-coarse:before:top-3.5" : ""}
      data-pdmux-host={host.id}
      data-pdmux-collapsed={row.collapsed ? "true" : "false"}
      data-pdmux-state={state}
      data-pdmux-selected={selected ? "true" : "false"}
    >
      <Collapsible.Trigger>
        {#snippet child({ props })}
          <Sidebar.MenuButton {...props} class={ROW} data-pdmux-fold data-pdmux-item="host" aria-label={[host.name, reachLabel(state), waitingHere > 0 ? fmt(copy.needsYou, { count: waitingHere }) : "", host.update?.label ?? "", host.power?.label ?? ""].filter(Boolean).join(" · ")}>
            <ReachDot {state} label={reachLabel(state)} class="size-4" />
            <span class="min-w-0 flex-1 truncate" data-pdmux-name title={host.name}>{host.name}</span>
            {#if waitingHere > 0}
              <AttentionCount count={waitingHere} data-pdmux-needs={waitingHere} />
            {/if}
            {#if host.update}
              <span class={MARK} title={host.update.label} data-pdmux-update={host.update.kind}>
                <CircleArrowUpIcon class={host.update.kind === "urgent" ? "text-destructive" : host.update.kind === "busy" ? "text-muted-foreground motion-safe:animate-pulse" : "text-primary"} aria-hidden="true" />
              </span>
            {/if}
            {#if host.power}
              <span class={MARK} title={host.power.label} data-pdmux-power={host.power.kind}>
                {#if host.power.kind === "error"}
                  <TriangleAlertIcon class="text-destructive" aria-hidden="true" />
                {:else if host.power.kind === "asleep"}
                  <MoonIcon class="text-muted-foreground" aria-hidden="true" />
                {:else}
                  <PowerIcon class="text-muted-foreground" aria-hidden="true" />
                {/if}
              </span>
            {/if}
          </Sidebar.MenuButton>
        {/snippet}
      </Collapsible.Trigger>

      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Sidebar.MenuAction
              {...props}
              showOnHover
              class={`top-0! right-0 size-8 ${COARSE_ACTION} pointer-coarse:opacity-100! data-[state=open]:opacity-100!`}
              aria-label={fmt(copy.hostMenu, { host: host.name })}
              data-pdmux-host-menu
            >
              <EllipsisIcon aria-hidden="true" />
            </Sidebar.MenuAction>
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
              {@const Icon = POWER_ICONS[item.label] ?? PowerIcon}
              <DropdownMenu.Item
                class={item.kind === "danger" ? "text-destructive focus:text-destructive" : ""}
                onSelect={() => power.choose(view as HostView, item)}
                data-pdmux-vm-action={item.action}
              >
                <Icon aria-hidden="true" />{i18n.t.vm.action[item.label]}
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

      <Collapsible.Content>
        <Sidebar.MenuSub aria-label={fmt(copy.sessionsOf, { host: host.name })} data-pdmux-sessions={host.id}>
          {#each sessions as session (session.key)}
            <Sidebar.MenuSubItem>
              <Sidebar.MenuSubButton class={SUB_ROW}>
                {#snippet child({ props })}
                  <!-- A button: an `<a>` without an address is not reachable by keyboard. -->
                  <button type="button" {...props} onclick={() => void revealSession(shell, session.slot, stacked.current)} data-pdmux-session={session.name} data-pdmux-item="session">
                    {@render sessionBody(session)}
                  </button>
                {/snippet}
              </Sidebar.MenuSubButton>
            </Sidebar.MenuSubItem>
          {:else}
            <li class="text-muted-foreground px-2 py-1 text-sm" data-pdmux-empty="sessions">{copy.noSessions}</li>
          {/each}
        </Sidebar.MenuSub>
      </Collapsible.Content>
    </Sidebar.MenuItem>
    {/snippet}
  </Collapsible.Root>
{/snippet}
