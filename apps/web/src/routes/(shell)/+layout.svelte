<script lang="ts">
  /**
   * The product shell: host cards │ splitter │ whatever the route puts on the right.
   *
   * THE SIDEBAR IS CHROME, NOT A PAGE. It used to belong to the dashboard, which made
   * the fleet invisible the moment you opened host management and re-seeded it (cards,
   * poll, widths) on the way back. Here it is mounted once for the whole group, so
   * `/hosts` renders inside the same frame the terminals do and the cards keep ticking
   * while you work on them.
   *
   * ⚠ THE PAGE MUST NOT SCROLL. The shell is a 100dvh grid and each column scrolls
   * itself; a document-level scrollbar is the exact signature of the layout bug that
   * once pushed the commit detail ~7,300px below the fold (ARCHITECTURE §7).
   */
  import "@pdmux/ui/styles.css";
  import { setIdentityPictures } from "@pdmux/ui";
  import { identityPictureMap } from "#lib/dashboard/identity-pictures.js";
  import { onDestroy, onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { beforeNavigate, goto, invalidateAll, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import {
    cardCollapsed,
    cardPrefs,
    countActivity,
    freshMetrics,
    SHELL_OVERLAY_QUERY,
    SHELL_STACKED_QUERY,
    setFilesTarget,
    setChatOpen,
    setChatPin,
  } from "@pdmux/core";
  import ImpersonationBanner from "#lib/components/impersonation-banner.svelte";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import HostEditPanel from "#lib/hosts/host-edit-panel.svelte";
  import { provideHostEditor } from "#lib/hosts/host-editor.svelte.js";
  import ShellSessionList from "#lib/dashboard/components/shell-session-list.svelte";
  import { revealChat } from "#lib/conversations/reveal.js";
  import type { PanelPlace } from "#lib/chat/chat-panel.svelte.js";
  import ChatArrivals from "#lib/chat/components/chat-arrivals.svelte";
  import ChatPanelView from "#lib/chat/components/chat-panel.svelte";
  import ShellRail from "#lib/dashboard/components/shell-rail.svelte";
  import { rememberShell } from "#lib/dashboard/shell-cookie.js";
  import { selectView, syncViewFromHistory } from "#lib/dashboard/mobile-view.svelte.ts";
  import { DASHBOARD_PATH, CONVERSATIONS_PATH, NOTES_PATH, TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import PhoneTabs, { type PhoneTab } from "#lib/dashboard/components/phone-tabs.svelte";
  import { needsYouCount } from "#lib/dashboard/overview/overview-model.js";
  import { type ShellHostRow, provideHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { trackVisualViewport } from "#lib/dashboard/visual-viewport.svelte.ts";
  import { toastOffsets } from "#lib/dashboard/toast-offset.js";
  import { type ShellView, provideShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { provideFileLinks } from "#lib/dashboard/file-links.svelte.js";
  import FileViewer from "#lib/dashboard/components/file-viewer.svelte";
  import {
    agentRowsFor,
    usageByHost,
    hostResources,
    hostSummary,
    metricsFeed,
    paneIndexesByHost,
    serviceOptionsFor,
  } from "#lib/dashboard/map.js";
  import { cardUpdate, paneSlots } from "#lib/dashboard/agent-update.js";
  import { relayMessages } from "#lib/dashboard/wording.js";
  import { programCopy } from "#lib/dashboard/terminal-clipboard.js";
  import { agentUpdateApi } from "#lib/dashboard/api.js";
  import { agentUpdateMessage } from "#lib/dashboard/wording.js";
  import AgentUpdateDialog from "#lib/dashboard/components/agent-update-dialog.svelte";
  import type { HostUpdateMark } from "@pdmux/ui";
  import { uiTranslate } from "#lib/dashboard/ui-i18n.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import { VmPowerController, provideVmPower } from "#lib/vm/power-controller.svelte.js";
  import VmPowerConfirm from "#lib/vm/vm-power-confirm.svelte";
  import { cardPowerKind, elapsedSeconds } from "#lib/vm/power.js";
  import type { HostPowerMark } from "@pdmux/ui";
  import type { LayoutData } from "./$types";
  import SettingsDialog from "#lib/settings/settings-dialog.svelte";
  import { WorkflowApprovals, provideWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import { provideSettings, settingsLocation } from "#lib/settings/settings-state.svelte.js";
  import { desktopActions } from "#lib/desktop.js";
  import { DesktopSession, provideDesktopSession } from "#lib/desktop/session.svelte.js";
  import DesktopLoginDialog from "#lib/desktop/login-dialog.svelte";
  import NoticePresenter from "#lib/notifications/notice-presenter.svelte";

  let { data, children }: { data: LayoutData; children: import("svelte").Snippet } = $props();

  const i18n = getI18n();
  const identityPictures = $derived(identityPictureMap(data.identityIcons, data.identityIconSource));
  setIdentityPictures(() => identityPictures);
  let settingsView: ShellView | undefined;
  const settingsDialog = provideSettings({
    onOpen: () => { settingsView = shell.view; },
    onClose: () => {
      if (settingsView) {
        shell.view = settingsView;
        replaceState("", { ...page.state, pdmuxView: settingsView });
        settingsView = undefined;
      }
    },
  });
  beforeNavigate(navigation => {
    if (!navigation.to || navigation.willUnload) return;
    const location = settingsLocation(navigation.to.url);
    if (!location) return;
    navigation.cancel();
    const fleetTab = navigation.to.url.searchParams.get("tab");
    if (location.tab === "fleet" && fleetTab) {
      const url = new URL(page.url.href);
      url.searchParams.set("tab", fleetTab);
      replaceState(url, page.state);
    }
    if (location.target) settingsDialog.target = location.target;
    settingsDialog.show(location.tab);
  });
  $effect(() => {
    if (!page.url.searchParams.has("preferences")) return;
    const location = settingsLocation(new URL(page.url.href));
    if (!location) return;
    untrack(() => {
      if (location.target) settingsDialog.target = location.target;
      settingsDialog.show(location.tab);
      const url = new URL(page.url.href);
      for (const key of ["preferences", "host", "scope"]) url.searchParams.delete(key);
      replaceState(url, page.state);
    });
  });
  onMount(() => desktopActions()?.onSettings?.(() => settingsDialog.show()));
  const t = $derived(uiTranslate(i18n.t));
  $effect(() => { void shell.feed.hosts; untrack(() => shell.syncSessions()); });

  /**
   * `untrack` because these are seeds, not reactive inputs: the feed owns the host list
   * from its first poll onwards, and re-seeding it when a loader re-runs (a locale
   * switch invalidates everything) would throw away live data and re-mount terminals.
   */
  const shell = untrack(() =>
    provideShellState({
      hosts: data.hosts,
      hostsOk: data.hostsOk,
      hostsFrom: data.hostsFrom,
      teamSharing: data.teamSharing,
      sharedSessions: data.sharedSessions,
      sharedSessionsOk: data.sharedSessionsOk,
      prefs: data.prefs,
      prefsOk: data.prefsOk,
      userId: data.user.id,
      activeLayout: data.activeLayout,
      fleet: data.fleet,
      // Read per notice: a locale switch must not leave the next notice in the old language.
      relayMessages: () => relayMessages(i18n.t),
      onClipboard: programCopy(() => i18n.t),
    }),
  );

  /** The desktop app's connection to a server; on the web it is never read. */
  const desktopSession = provideDesktopSession(new DesktopSession(untrack(() => data.desktopStatus), {
    reload: async (signInChanged) => {
      if (signInChanged) await shell.signInChanged();
      await invalidateAll();
      await shell.feed.refresh();
    },
    failed: () => toast.error(i18n.t.desktop.failed),
  }));
  onMount(() => (untrack(() => data.desktopStatus.local) ? desktopSession.start() : undefined));

  /** The one file viewer of the shell, which every terminal's file links open. */
  const fileLinks = provideFileLinks((hostId) => shell.feed.hosts.find((host) => host.id === hostId));

  /**
   * "Open in Files": the files dock shows the file where it lives, the way a click in its own
   * listing would (`FilesDock.openFile`), and the layout remembers the place as it does for any
   * directory the dock opens.
   */
  function showInFiles(hostId: string, file: string): void {
    const parts = file.split("/");
    parts.pop();
    const directory = parts.join("/");
    if (page.url.pathname !== TERMINALS_PATH) void goto(TERMINALS_PATH);
    // The chat lies over the files, and a phone's sheet over their view.
    shell.chat.close();
    if (stacked.current) selectView(shell, "files");
    else if (!shell.layout.filesOpen) shell.apply({ ...shell.layout, filesOpen: true });
    void (async () => {
      if (shell.files.hostId !== hostId) await shell.files.open(hostId, directory);
      await shell.files.openFile(file);
      shell.apply(setFilesTarget(shell.layout, shell.files.hostId, shell.files.path));
    })();
  }

  /**
   * The approval inbox, read once for the whole shell. None when runs cannot start here:
   * the server's `workflowsEnabled` is off, or this is the desktop shell, whose local API
   * does not load the workflow module.
   */
  /**
   * Workflows are a place wherever the server has them: everywhere but the desktop's local API.
   * Switched off (`workflowsEnabled`), the place stays. Its page says that no run starts and
   * leads an administrator to the switch; with the entry hidden nothing led to that page, and a
   * server that had never turned workflows on looked like a server without them.
   */
  const workflowsShown = $derived(!data.desktopStatus.local);
  const approvals = untrack(() => (data.workflowsEnabled && !data.desktopStatus.local ? new WorkflowApprovals(shell.feed) : null));
  provideWorkflowApprovals(approvals);

  // One power controller for every pane and card in the shell, and one confirmation.
  const vmPower = provideVmPower(new VmPowerController({
    refresh: () => shell.feed.refresh(),
    messages: () => i18n.t,
    canManage: () => data.canManage,
  }));

  const layout = $derived(shell.layout);

  const fresh = $derived(freshMetrics(metricsFeed(shell.feed.hosts, shell.feed.now), shell.feed.now));
  const freshById = $derived(new Map((fresh ?? []).map((row) => [row.id, row])));

  /**
   * The card's one line, composed here because this is the only place that has both
   * the verdict (`cardUpdate`) and the catalogue (`fmt`). The package receives a
   * shape and a sentence, never a version string it would have to format.
   */
  function updateMark(host: HostView): HostUpdateMark | null {
    if (!data.canManage) return null;
    const verdict = cardUpdate(host);
    if (!verdict) return null;
    // `short` is the badge's one word on the row's meta line; `label` stays the sentence the
    // badge is named by and the tooltip says, so the version and the phase are not lost.
    if (verdict.kind === "busy") {
      return {
        kind: "busy",
        // The phase word, never a percentage: `updateProgressPct` is only meaningful
        // while downloading and pins to 100 for the rest, so a number here would sit
        // frozen inside a tooltip nobody watches.
        label: fmt(i18n.t.dash.agent.cardUpdating, { phase: i18n.t.dash.agent.phase[verdict.phase as keyof typeof i18n.t.dash.agent.phase] }),
        short: i18n.t.dash.agent.cardBadge.busy,
      };
    }
    const key = verdict.kind === "urgent" ? i18n.t.dash.agent.cardUpdateIncompatible : i18n.t.dash.agent.cardUpdate;
    return { kind: verdict.kind, label: fmt(key, { version: verdict.version }), short: i18n.t.dash.agent.cardBadge[verdict.kind] };
  }

  /** The machine's line on its card, worded here for the same reason as `updateMark`. */
  function powerMark(host: HostView): HostPowerMark | null {
    const kind = cardPowerKind(host.vm);
    const vm = host.vm;
    if (!kind || !vm) return null;
    if (kind === "busy" && vm.operation) {
      const label = fmt(i18n.t.vm.progress, {
        operation: i18n.t.vm.operation[vm.operation.action],
        name: vm.operation.requestedBy.name ?? i18n.t.vm.someone,
        seconds: elapsedSeconds(vm, shell.feed.now),
      });
      return { kind, label, short: i18n.t.vm.operation[vm.operation.action] };
    }
    // The badge's word leads the sentence, so what is read aloud contains what is on screen.
    if (kind === "error" && vm.error) return { kind, label: `${i18n.t.vm.cardError} · ${vmPower.describe(null, vm.error.code)}`, short: i18n.t.vm.cardError };
    return { kind, label: `${i18n.t.vm.badge} · ${i18n.t.vm.state[vm.state]}`, short: i18n.t.vm.state[vm.state] };
  }

  /**
   * ⚠ WHILE THE SERVER IS UNREACHABLE NO HOST IS ONLINE TO THIS SCREEN. The rows are the last
   * answer, kept so the column does not blank, but drawing them green with their last
   * percentages is exactly the lie an outage used to tell. Each card reads as unknown and the
   * column says why at its top.
   */
  const serverLost = $derived(!shell.feed.connection.online);
  /** Terminal cells per host, numbered as the pane headers number them (`#N` = index + 1). */
  const panesByHost = $derived(paneIndexesByHost(layout.slots));
  const usage = $derived(usageByHost(shell.feed.hosts, shell.feed.now));
  const cards = $derived(
    shell.orderedHosts.map((host): ShellHostRow => ({
      view: host,
      host: serverLost
        ? { ...hostSummary(host, updateMark(host), powerMark(host)), state: "unknown" as const }
        : hostSummary(host, updateMark(host), powerMark(host)),
      agents: agentRowsFor(host, usage.get(host.id), shell.providers, shell.feed.now, !serverLost && host.online),
      resources: hostResources(host, serverLost ? undefined : freshById.get(host.id), !serverLost && host.online),
      history: shell.feed.history[host.id] ?? null,
      services: serviceOptionsFor(host),
      prefs: cardPrefs(layout.cards, host.id),
      collapsed: cardCollapsed(layout.cards, host.id),
      panes: panesByHost.get(host.id) ?? [],
      // The sessions' last report, like the rows above: none while the server or the host is gone.
      activity: !serverLost && host.online ? countActivity(host.sessions, shell.feed.now) : null,
    })),
  );
  provideHostRows(() => cards);

  // --- navigation -----------------------------------------------------------
  // At desktop widths the rail (`ShellRail`) holds the places, the language, the settings and the
  // signed-in user; on a phone the tab bar holds the places and home's header the rest.
  // The terminal grid (`/terminals`, 2026-12-10; it was `/`) is the one route with regions of
  // its own; every other route, the overview dashboard included, is a page in the main area.
  const onTerminals = $derived(page.url.pathname === TERMINALS_PATH);
  // Every exchange of notes is a page of the terminals: no grid, but their session list and their place.
  const onNotes = $derived(page.url.pathname === NOTES_PATH || page.url.pathname === CONVERSATIONS_PATH);

  // --- narrow screens: one region at a time ---------------------------------
  // Three regions side by side need about 1000px. Below that they were stacked and the
  // terminals measured 0px tall, so a phone shows one region and the tab bar chooses.
  // "A phone" is `SHELL_STACKED_QUERY`: under 700px, or under 900px and under 500px tall. An
  // upright tablet or an unfolded foldable gets the desktop shell, a phone held sideways not.
  // A route other than `/` has no terminal or dock region to compete with, so its own
  // panel IS the view — deriving it means `data-view` can never name a region the
  // current route did not render.
  const view = $derived(onTerminals ? shell.view : "page");
  /** Same breakpoint as the dashboard page: below it one region is shown at a time. */
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, untrack(() => data.shellHint));
  /**
   * `data-dock` follows the dashboard's dock rather than the preference alone: the last
   * two grid tracks are filled by the dashboard page only, so leaving them open on
   * `/hosts` would reserve an empty ~420px column beside the host list.
   *
   * ⚠ ANY PANEL OPENS THE TRACK. The column holds the commit graph and the file
   * explorer, with the chat over them, and reading only `dockOpen` would give the explorer a zero-width column
   * whenever the graph was closed — visible as "the toggle does nothing".
   */
  const dockOpen = $derived(
    page.url.pathname === TERMINALS_PATH
      ? layout.dockOpen || layout.filesOpen || layout.chatOpen
      : !stacked.current && shell.chat.open && page.url.pathname !== CONVERSATIONS_PATH,
  );
  /**
   * The chat panel's state is the layout's beside the terminals only (`ChatPanel.place`). A phone's sheet
   * and a panel opened beside another page belong to that visit: moving on closes them.
   */
  const chatPlace: PanelPlace = {
    get open() { return shell.layout.chatOpen; },
    get pin() { return shell.layout.chatPin; },
    setOpen: (open) => shell.apply(setChatOpen(shell.layout, open)),
    setPin: (pin) => shell.apply(setChatPin(shell.layout, pin)),
  };
  $effect.pre(() => {
    shell.chat.place = !stacked.current && page.url.pathname === TERMINALS_PATH ? chatPlace : null;
  });
  // By the path alone: `page.url` is set again for a change of query or history state, which leaves no page.
  const pathname = $derived(page.url.pathname);
  $effect.pre(() => {
    void pathname;
    untrack(() => shell.chat.leave());
  });
  // The server's next first paint starts from what this device measured (`SHELL_COOKIE`).
  $effect(() => rememberShell(stacked.current));
  /**
   * The desktop shell below 1200px: the list and the docks open OVER the terminals (`styles.css`, the overlay
   * range), so a pane keeps its width whatever opens. The list there floats from the toolbar's
   * button and starts closed; the saved `sidebarOpen` is a wide window's.
   */
  const overlay = new MediaQuery(SHELL_OVERLAY_QUERY, false);
  $effect(() => {
    shell.overlay = overlay.current;
    if (!overlay.current) shell.listFloating = false;
  });
  /**
   * The list is the terminal page's: at desktop widths the other places have no column (Home and
   * Hosts list their own things; Workflows draws its own list). A phone keeps its servers view.
   */
  const listShown = $derived((onTerminals || onNotes) && page.url.pathname !== CONVERSATIONS_PATH && shell.listOpen);
  /** A floating list closes on Escape and on a press outside it and its button. */
  function closeFloating(event: PointerEvent | KeyboardEvent): void {
    if (!shell.listFloating) return;
    if (event instanceof KeyboardEvent) {
      if (event.key === "Escape") shell.listFloating = false;
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("[data-pdmux-sidebar], [data-testid='toggle-sidebar'], [data-slot='dropdown-menu-content'], [role='dialog']")) return;
    shell.listFloating = false;
  }
  /** The phone's tab on screen: the route's place; on the terminal page, the servers view is Hosts. */
  const phoneTab = $derived.by((): PhoneTab | null => {
    const path = page.url.pathname;
    if (path === DASHBOARD_PATH) return "home";
    if (onTerminals || onNotes) return "terminal";
    if (path === "/workflows" || path.startsWith("/workflows/")) return "workflows";
    if (path === "/hosts" || path.startsWith("/hosts/")) return "hosts";
    return null;
  });
  /** The phone's Home badge: the home page's "needs you", counted by the same function. */
  // What needs the person: ONE number for the rail's Home, the phone's Home tab and the desktop
  // app's icon (`needsYouCount`), computed here and handed to each.
  const needsYou = $derived(needsYouCount(cards, approvals?.items ?? [], shell.feed.now));
  async function choosePhoneTab(tab: PhoneTab): Promise<void> {
    if (tab === "home") return void (await goto(DASHBOARD_PATH));
    if (tab === "workflows") return void (await goto("/workflows"));
    // The hosts tab is the hosts page; the phone's own rows are drawn there (2026-12 redesign).
    if (tab === "hosts") return void (await goto("/hosts"));
    await chooseView("terminal");
  }
  /**
   * A Back press restores a history entry; this is the half of the loop that turns that into
   * a visible tab change.
   *
   * ⚠ `untrack` around the write. The helper compares against `shell.view` before setting
   * it, so without this the effect would depend on the very state it mutates — Svelte
   * reported `effect_update_depth_exceeded` and the whole shell stopped updating (a tab tap
   * did nothing at all). The tracked input is the history entry, and only that.
   */
  $effect(() => {
    const entry = page.state;
    // invalidateAll may replace shallow page state during a settings save. Keep
    // the background region and restore its history value when the modal closes.
    if (settingsDialog.open) return;
    untrack(() => syncViewFromHistory(shell, entry));
  });

  /**
   * The software keyboard. `dvh` does not account for it on either engine (iOS leaves the
   * layout viewport alone; Android resizes only the visual viewport by default), so a shell
   * sized in `dvh` keeps the terminal's last rows and the key row underneath the keyboard.
   */
  const keyboard = trackVisualViewport();
  $effect(() => {
    shell.keyboardOpen = keyboard.open;
  });

  /**
   * The phone's tab bar, measured, so a toast lands above it instead of over the four tabs
   * (`toastOffsets`). Observed rather than read once: the bar is hidden at desktop widths and
   * while the keyboard is up, and its row is shorter in landscape — each of those is a resize.
   */
  let shellElement = $state<HTMLElement | null>(null);
  let tabBarHeight = $state(0);
  $effect(() => {
    const bar = shellElement?.querySelector(":scope > [data-pdmux-region='tabs']");
    if (!bar) return;
    const observer = new ResizeObserver(([entry]) => (tabBarHeight = entry?.borderBoxSize[0]?.blockSize ?? 0));
    observer.observe(bar);
    return () => observer.disconnect();
  });

  async function chooseView(id: string): Promise<void> {
    // The tab bar is only rendered on a narrow screen, where a non-dashboard route
    // occupies the whole shell — so choosing a region has to come home first.
    if (!onTerminals) await goto(TERMINALS_PATH);
    selectView(shell, id as ShellView);
  }

  // --- agent update -------------------------------------------------------
  // The card emits a host id and the app owns the confirm, because `@pdmux/ui` cannot import
  // shadcn and must not learn to. The anchor the card passes is no longer needed (the confirm is
  // centred), but the callback keeps its shape for the package.
  let updating = $state<{ hostId: string } | null>(null);
  const updatingHost = $derived(shell.feed.hosts.find((host) => host.id === updating?.hostId) ?? null);

  function openUpdate(hostId: string): void {
    updating = { hostId };
  }

  async function runUpdate(host: HostView): Promise<void> {
    try {
      // ⚠ PIN THE VERSION THE CONFIRMATION SHOWED. Omitting it lets the server resolve the
      // latest at the moment the request lands, so a release published between opening
      // the confirmation and pressing it deploys a binary nobody agreed to — a
      // confirmation that does not bind what it confirms. `/hosts` already pins.
      await agentUpdateApi.host(host.id, { version: host.latestAgentVersion });
      // The same GET /hosts the sidebar already reads carries every phase after this,
      // so there is nothing to poll separately.
      await shell.feed.refresh();
    } catch (error) {
      toast.error(agentUpdateMessage(error, i18n.t));
    }
  }

  // --- adding and removing a host, in the column itself ---------------------
  /**
   * The fleet column IS the fleet, so what you do to a fleet happens here.
   *
   * Both halves used to happen somewhere else. "Add" was a link to `/hosts`, which
   * answered "add a machine" by taking the operator off the dashboard; and "remove"
   * had no affordance at all — the only delete lived in the host list's row menu, a
   * navigation and three clicks away from the card you were looking at when you
   * decided the machine was gone. Neither dialog needs a page: they are mounted by
   * the shell, so the layout behind them is exactly where it was when they close.
   */
  const hostEditor = provideHostEditor();
  // An open settings dialog or edit panel keeps the toasts above its footer (`toast-offset.ts`).
  const toastPlacement = $derived(toastOffsets(settingsDialog.open, tabBarHeight, Boolean(hostEditor.mode) || shell.chat.open, shell.keyRowHeight, keyboard.keyboard));
  /** The edit panel takes its 480px beside the page from 1200px. */
  const panelBeside = $derived(Boolean(hostEditor.mode));


  /**
   * The list's width, fixed (2026-12 redesign, B). It was a splitter and a saved width from 180 to
   * 720px; the saved `sidebarWidth` is still read with the layout and ignored here.
   */
  const LIST_WIDTH = 232;
  /**
   * The terminal toolbar's row; a dock floating over the terminals starts under it. 48px on a
   * coarse pointer, where its controls are 44px (`terminal-toolbar.svelte`).
   */
  const coarsePointer = new MediaQuery("pointer: coarse");
  const toolbarHeight = $derived(coarsePointer.current ? 48 : 40);

  onMount(() => {
    shell.start();
    approvals?.start();
  });
  onDestroy(() => {
    approvals?.dispose();
    shell.stop();
  });
</script>

<svelte:window onpointerdown={closeFloating} onkeydown={closeFloating} />

<div
  class="flex h-dvh min-h-0 flex-col"
  style={keyboard.open ? `height:${keyboard.height}px` : undefined}
>
  {#if data.impersonating}
    <ImpersonationBanner email={data.user.email} />
  {/if}
  <!-- `data-pdmux-shell` names the markup drawn: on the server the guess, after hydration the
       measured answer. The stylesheet keeps the phone's grid for phone markup on a wide screen, so
       the first paint and the grid always agree (`@pdmux/ui` styles.css, the desktop grid).
       `main`, not a div: this shell IS the page's content, and the landmark is what lets
       a screen reader (and the shared "back to home" check) find it.
       Collapsing the sidebar is a dashboard choice; other pages keep the fleet visible. -->
  <main
  bind:this={shellElement}
  class={["pdmux pdmux-shell min-h-0 flex-1", panelBeside ? "min-[1200px]:pe-[480px]" : ""]}
  data-testid="dashboard-shell"
  data-pdmux-shell={stacked.current ? "stacked" : "wide"}
  data-sidebar={listShown ? "open" : "hidden"}
  data-list-float={(onTerminals || onNotes) && shell.overlay && shell.listFloating ? "open" : "closed"}
  data-dock={dockOpen ? "open" : "closed"}
  data-view={view}
  data-edit-panel={panelBeside ? "open" : "closed"}
  data-keyboard={keyboard.open ? "open" : "closed"}
  style="height:auto;--pdmux-rail:56px;--pdmux-left:{LIST_WIDTH}px;--pdmux-dock-top:{toolbarHeight}px;--pdmux-right:{layout.dockWidth}px"
>
  <!-- The rail is a desktop's; a phone moves between places with the tab bar and the column. -->
  {#if !stacked.current}
    <ShellRail user={data.user} canManage={data.canManage} desktopStatus={data.desktopStatus} workflows={workflowsShown} waiting={needsYou} />
    <!-- At desktop widths the column lists the sessions (2026-12 redesign, B). A phone has no
         column: the session sheet picks and manages sessions, and the hosts tab is `/hosts`. The
         page of every chat draws its list of chats there instead, so no session is listed twice. -->
  {#if page.url.pathname !== CONVERSATIONS_PATH}
  <ShellSessionList
    rows={cards}
    connection={shell.feed.connection.state}
    canManage={data.canManage}
    power={vmPower}
    {t}
    onAddHost={data.canManage ? () => hostEditor.add() : undefined}
    onUpdateAgent={openUpdate}
    onToggleCollapse={(hostId: string) => shell.toggleCollapsed(hostId)}
    onMove={(from: number, to: number) => shell.moveCard(from, to)}
  />
  {/if}
  {/if}

  {@render children()}

  <!-- Over the dock's column, so the commit dock and the files stay as they are under it. -->
  <ChatPanelView source={shell} onTerminal={onTerminals ? undefined : (target) => revealChat(shell, target, i18n.t.conversationNav.gone)} />

  <!-- Last in DOM order and pinned to row 2 by CSS, so what a route renders cannot
       displace it. Hidden entirely at desktop widths. -->
  <PhoneTabs active={phoneTab} workflows={workflowsShown} waiting={needsYou} onSelect={choosePhoneTab} />
  </main>
</div>


<SettingsDialog data={data} />
{#if data.desktopStatus.local}<DesktopLoginDialog session={desktopSession} />{/if}
<NoticePresenter userId={data.user.id} waiting={needsYou} />

<!-- One confirm for every agent update (design contract §6 rule 4): the host menu used to open a
     popover of its own here, a third frame around the same body. -->
<AgentUpdateDialog
  bind:open={() => updating !== null && updatingHost !== null, (next) => { if (!next) updating = null; }}
  host={updatingHost}
  slots={paneSlots(shell.layout.slots)}
  onConfirm={runUpdate}
/>

<!-- The one host edit panel (contract §6 rule 4), mounted by the shell so adding and removing
     never move the screen underneath. The hosts page, the host page and the list column's host
     menu all open it through `HostEditor`. A host deleted from its own page leaves that page. -->
<HostEditPanel editor={hostEditor} onDeleted={(id) => { if (page.url.pathname === `/hosts/${id}`) void goto("/hosts"); }} />

<ChatArrivals />

<FileViewer viewer={fileLinks.viewer} {t} onShowInFiles={showInFiles} />

<VmPowerConfirm power={vmPower} panesOn={(hostId: string) => shell.layout.slots.filter((slot) => slot?.hostId === hostId).length} />
<Toaster offset={toastPlacement.offset} mobileOffset={toastPlacement.mobileOffset} />
