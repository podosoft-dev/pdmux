<script lang="ts">
  import { desktopTerminalSurface, terminalPreferences } from "#lib/desktop/terminal-preferences.svelte.js";
  /**
   * The dashboard's own half of the shell: terminals and the commit graph.
   *
   * The host sidebar and the splitter beside it belong to `(shell)/+layout.svelte`, so
   * what is left here is the right-hand side — toolbar, terminal grid, dock — plus the
   * decisions that drive them. Every state transition is a pure reducer from
   * `@pdmux/core` (`cycleMode`, `pickerApply`, `toggleZoom`, …) and every pixel is a
   * component from `@pdmux/ui`. That split is what makes the same behaviour testable
   * without a browser and reusable outside this app — and it is why there is no bespoke
   * grid maths here to get wrong.
   *
   * ⚠ These three elements are direct children of the shell's grid and fill its last
   * three tracks. Wrapping them in a div would collapse all three into one.
   */
  // xterm ships its own stylesheet and the package deliberately does not import it
  // (a consumer that never opens a terminal should not pay for it). The dashboard
  // always can, so it does — without it the terminal renders in the wrong place.
  import "@xterm/xterm/css/xterm.css";
  import { onMount, untrack } from "svelte";
  import { page as appPage } from "$app/state";
  import { HostNames, SplitHandle, TerminalGrid, TerminalTargetPicker, terminalPalette } from "@pdmux/ui";
  import type { FsDirView, PickerHost, PickerTarget, TerminalPaneActionContext } from "@pdmux/ui";
  import { MediaQuery } from "svelte/reactivity";
  import {
    SHELL_STACKED_QUERY,
    type GridMode,
    type HistoryLine,
    type TerminalSlot,
    type TerminalLayout,
    clampedPage,
    clearSlot,
    cycleMode,
    focusSlot,
    revealSlot,
    movePage,
    pageCount,
    pickerApply,
    removeSlot,
    setDockTarget,
    setSlotPresentation,
    setDockWidth,
    swapSlots,
    setDockDetailHeight,
    slotLabel,
    soloIndex,
    soloLayout,
    soloStep,
    setFilesShare,
    setFilesTarget,
    toggleDock,
    toggleDockRefs,
    toggleFiles,
    toggleZoom,
    adoptNativeSession,
    renameSlotSessions,
    paneCellOf,
  } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import { errorCode, terminalApi } from "#lib/dashboard/api.js";
  import { phonePaneTitle } from "#lib/dashboard/phone-title.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import CommitDock from "#lib/dashboard/components/commit-dock.svelte";
  import FilesDockPanel from "#lib/dashboard/components/files-dock.svelte";
  import { FilesDock } from "#lib/dashboard/files-dock.svelte.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { focusTerminal } from "#lib/chat/focus-terminal.js";
  import { followedSlot, paneTarget } from "#lib/chat/pane-target.js";
  import TerminalToolbar from "#lib/dashboard/components/terminal-toolbar.svelte";
  import LayoutPresetMenu from "#lib/dashboard/components/layout-preset-menu.svelte";
  import PhoneTerminalHead from "#lib/dashboard/components/phone-terminal-head.svelte";
  import { Portal } from "bits-ui";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { managedSessions } from "#lib/dashboard/session-manager.js";
  import { sessionListGroups, type ListedSession } from "#lib/dashboard/session-list.js";
  import { revealSession } from "#lib/dashboard/reveal-session.js";
  import { selectView } from "#lib/dashboard/mobile-view.svelte.js";
  import SessionTerminateDialog from "#lib/dashboard/components/session-terminate-dialog.svelte";
  import PanePreview from "#lib/chat/components/pane-preview.svelte";
  import TerminalPaneActions from "#lib/dashboard/components/terminal-pane-actions.svelte";
  import TerminalPaneWarning from "#lib/dashboard/components/terminal-pane-warning.svelte";
  import SessionRenameDialog from "#lib/dashboard/components/session-rename-dialog.svelte";
  import TerminalPresentationDialog from "#lib/dashboard/components/terminal-presentation-dialog.svelte";
  import VmPaneVeil from "#lib/vm/vm-pane-veil.svelte";
  import { pickerHosts } from "#lib/dashboard/map.js";
  import { bannerStatus } from "#lib/dashboard/terminal-relay.js";
  import { terminalWindowUrl } from "#lib/dashboard/terminal-window.js";
  import { dismissOnOutside } from "#lib/dashboard/popover-dismiss.svelte.ts";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import ApprovalInbox from "#lib/workflows/components/approval-inbox.svelte";
  import { uiTranslate } from "#lib/dashboard/ui-i18n.js";
  import { pictureSender } from "#lib/dashboard/session-picture.js";
  import { readTerminalHistory } from "#lib/dashboard/terminal-history.js";
  import { useFileLinks } from "#lib/dashboard/file-links.svelte.js";
  import type { PageData } from "./$types";
  import OriginFilter from "#lib/team-shares/origin-filter.svelte";
  import { ALL_ORIGINS, matchesOrigin, mayOperate, paneViewOnly, sharedSessionLabel, sharingOf, shortTeamName, shownOriginFilters, type OriginChoice, type Sharing } from "#lib/team-shares/list-origin.js";

  let { data }: { data: PageData } = $props();

  const i18n = getI18n();
  const t = $derived(uiTranslate(i18n.t));
  const shell = useShellState();
  const fileLinks = useFileLinks();

  const layout = $derived(shell.layout);
  let editing = $state.raw<TerminalSlot | null>(null);
  let presentationOpen = $state(false);
  let renameOpen = $state(false);
  let renaming = $state<TerminalSlot | null>(null);
  const editingSlot = $derived((editing && layout.slots[paneCellOf(layout, editing)]) ?? null);
  /**
   * The native sessions a team shares on their own, read with every host read (`ShellState.sharedSessions`),
   * so a host share taken back while its session stays shared never leaves an operating pane unreachable.
   */
  const sharedSessions = $derived(shell.sharedSessions);
  const hostById = $derived(new Map(shell.feed.hosts.map((host) => [host.id, host])));
  /** With the hosts a team reaches me only through a shared session: named, and not drawn as unreachable. */
  const grid = $derived(shell.gridHosts);
  /** With the hosts of the account's other workspaces its panes are on: named, and not "unreachable". */
  const paneHosts = $derived([...grid, ...shell.elsewhereHosts.map((host) => ({ ...host, name: host.name || (host.unshared ? i18n.t.pdmux.pane.unsharedHost : i18n.t.pdmux.pane.elsewhereHost) }))]);
  const elsewhere = $derived(new Set(shell.elsewhereHosts.map((host) => host.id)));
  const unshared = $derived(new Set(shell.elsewhereHosts.filter((host) => host.unshared).map((host) => host.id)));
  // A host that was away and is reachable again is dialled at once, not after the backoff
  // its absence grew to (see `TerminalRelay.noteReachable`).
  // The layout on screen was deleted elsewhere (or a save found it gone): the shell already moved
  // to the built-in one; say so once per move.
  let layoutGoneSeen = shell.layoutGone;
  $effect(() => {
    const gone = shell.layoutGone;
    if (gone === layoutGoneSeen) return;
    layoutGoneSeen = gone;
    toast.info(i18n.t.dash.layouts.gone, { id: "layout-gone" });
  });

  $effect(() => {
    shell.relay.noteReachable(grid.filter((host) => host.online).map((host) => host.id));
  });

  /**
   * A narrow screen renders ONE pane — and renders it from a projection, never by writing
   * to the stored layout. `layout.mode` is the user's desktop split, persisted per user
   * and shared across devices: a phone that saved `tab` would silently reduce their
   * desktop to one terminal. `SHELL_STACKED_QUERY` is the same query the stylesheet
   * stacks at, so the CSS and this code cannot disagree about how many cells are shown.
   *
   * ⚠ `MediaQuery` DIRECTLY, NOT `IsMobile`, for one reason: the second argument.
   *
   * A media query has no answer on the server, and its default assumption is "not
   * matching" — i.e. desktop. So a phone server-rendered the full saved split and then
   * collapsed to one pane the instant it hydrated: the whole 3x3 appearing and vanishing
   * on every refresh. Seeding the fallback with the request's own hint makes first paint
   * agree with what the device will decide a moment later.
   *
   * `IsMobile` is a managed file and takes no fallback, so this is spelled out here
   * rather than forked (it also knows only a width, and the shell's rule has a height too).
   * The query is the stylesheet's own (TC-PDUI-280).
   */
  // `untrack`: the hint is a SEED for the first render, deliberately not reactive — the
  // live media query is what may change afterwards, and re-seeding from a loader re-run
  // would fight it.
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, untrack(() => data.shellHint));
  /** The desktop slab wears the terminal theme the user chose: one surface, head and terminal. */
  const slabTheme = $derived.by(() => {
    const theme = terminalPreferences.value.theme;
    const palette = terminalPalette(theme);
    return { background: palette.background ?? "#2b2b2b", foreground: palette.foreground ?? "#d2d2d2", dark: theme !== "light" };
  });
  const coarse = new MediaQuery("pointer: coarse");
  /**
   * Whether the commit panel is mounted in the dock region. On a desktop that is the dock
   * toggle. A phone has no toggle — its Git tab IS the dock region — so there the panel is
   * always mounted; following the desktop toggle left the tab blank for every account
   * that had not opened the dock on a desktop (`dockOpen` defaults to false).
   */
  const commitsMounted = $derived(layout.dockOpen || stacked.current);
  // Mobile tabs are navigation, independent of the saved desktop panel toggles.
  const filesMounted = $derived(layout.filesOpen || stacked.current);
  /** Cursor override, so the pager can sit on an EMPTY cell (which has no slot to focus). */
  let cursor = $state<number | null>(null);
  const soloAt = $derived(cursor ?? soloIndex(layout));
  const viewLayout = $derived(stacked.current ? soloLayout(layout, soloAt) : layout);
  const pages = $derived(pageCount(viewLayout));
  /**
   * The phone's sessions: the list column's rows, the ones that need a person first; the one on
   * screen is the pane the phone shows (its local cursor), not the shared focus.
   */
  const hostRows = useHostRows();
  const phoneSessions = $derived.by((): ListedSession[] => {
    if (!stacked.current) return [];
    const rows = hostRows();
    const groups = sessionListGroups(rows, (row) => row.host.id, managedSessions(rows.map((row) => row.view), "", "", shell.feed.now), layout);
    const all = [...groups.attention, ...groups.hosts.flatMap((group) => group.sessions)];
    return all.map((session) => ({ ...session, selected: session.pane === soloAt + 1 }));
  });
  const phoneCurrent = $derived(phoneSessions.find((session) => session.selected) ?? null);
  /** The slot of the pane a phone shows. */
  const phoneSlotId = $derived(stacked.current ? (layout.slots[soloAt]?.id ?? null) : null);
  /** The pane a phone shows: its display name and tags go in the header. */
  const phoneSlot = $derived(stacked.current ? (layout.slots[soloAt] ?? null) : null);
  // The chat panel shows the session of the pane in focus; a phone's is the pane on screen.
  const chatSlot = $derived(stacked.current ? phoneSlot : followedSlot(layout.slots, layout.focusId));
  $effect(() => {
    const host = chatSlot ? hostById.get(chatSlot.hostId) : undefined;
    // A pane of a computer that is not shared here has no chat to read: its id is all there is of it.
    const target = paneTarget(chatSlot && unshared.has(chatSlot.hostId) ? null : chatSlot, host?.label ?? null, i18n.t.pdmux.pane.shell, host?.sessions);
    const focused = chatSlot !== null;
    // Read here: the panel of who signed in next follows the same pane from the start.
    const chat = shell.chat;
    untrack(() => chat.follow(target, focused));
  });
  /** The pane on screen when the session list has no row for it (a session shared on its own): named, not "no terminal". */
  const phoneHostNames = new HostNames();
  const phoneHostName = $derived(phoneHostNames.read(paneHosts));
  const phonePane = $derived(phonePaneTitle(phoneCurrent, phoneSlot, phoneHostName, i18n.t.pdmux.pane.shell));
  /**
   * `?gesture=1` draws the gesture readout over every pane.
   *
   * ⚠ IT EXISTS BECAUSE A PHONE HAS NO CONSOLE. "Scrolling works sometimes" could only be
   * answered from the device it happens on, and the three routes a drag can take (a wheel to the
   * program, a request for the multiplexer's history, or nothing) are invisible from the outside.
   * The URL owns the flag rather than a setting: it is a debugging session, not a preference, and
   * it must not survive into somebody else's screen.
   */
  const diagnostics = $derived(appPage.url.searchParams.get("gesture") === "1");

  const page = $derived(clampedPage(viewLayout));

  /**
   * The pager. On a desktop it turns the page; on a phone, where a page IS one cell, it
   * steps terminal by terminal — the same rule with a window of one, including the spare
   * empty cell at the end that is how a phone reaches "add a terminal".
   */
  function paged(delta: number): void {
    if (!stacked.current) {
      shell.apply(movePage(layout, delta));
      return;
    }
    const next = soloStep(layout, soloAt, delta);
    cursor = next;
    // ⚠ The cursor stays LOCAL — no `apply()`.
    //
    // The layout is one row shared by every device this user is signed in on, so writing
    // "which cell a phone is looking at" travels to their desktop and moves the focus ring
    // there. Paging on a phone is navigation, not a change to the arrangement. The pane's
    // own tap still focuses it (that is what raises the software keyboard).
  }
  /**
   * A terminal number pressed on a host card. A desktop turns to the page and focuses the
   * pane (a layout change, like the pager); a phone moves its LOCAL cursor, for the same
   * reason `paged` does not write it.
   */
  let handledPaneRequest = 0;
  $effect(() => {
    const request = shell.paneRequest;
    if (!request || request.seq === handledPaneRequest) return;
    handledPaneRequest = request.seq;
    untrack(() => {
      if (stacked.current) cursor = request.index;
      else shell.apply(revealSlot(layout, request.index));
    });
  });
  const takenSessions = $derived(
    layout.slots.filter((slot): slot is TerminalSlot => Boolean(slot?.session)).map((slot) => slot.session ?? ""),
  );

  // --- terminal target picker -----------------------------------------------
  let terminating = $state<TerminalSlot | null>(null);
  let terminateOpen = $state(false);

  type Anchor = { x: number; y: number };
  let picker = $state<{ index: number | null; hostId: string | null; anchor: Anchor } | null>(null);

  /**
   * Team sharing in the picker: each host with where it comes from, a host shared at view offering only
   * its sessions, and the native sessions a team shares on their own (`GET /shares/sessions`, which leaves
   * out hosts I reach whole) as one more host each. Asked again every time the picker opens.
   */
  let pickerOrigin = $state<OriginChoice>(ALL_ORIGINS);
  function shareBadge(sharing: Sharing | null): { label: string; title: string } | undefined {
    if (sharing?.origin !== "team" || !sharing.share) return undefined;
    const words = i18n.t.teamShares;
    const level = words.levels[sharing.share.level];
    return { label: fmt(words.list.badge, { team: shortTeamName(sharing.share.teamName), level }), title: fmt(words.list.badgeTitle, { team: sharing.share.teamName, level }) };
  }
  const pickerEntries = $derived.by((): { host: PickerHost; sharing: Sharing | null }[] => {
    const listed = pickerHosts(shell.feed.hosts).map((host) => {
      const sharing = sharingOf(hostById.get(host.id) ?? {});
      const badge = shareBadge(sharing);
      return { host: { ...host, ...(badge ? { badge } : {}), ...(mayOperate(sharing) ? {} : { attachOnly: true }) }, sharing };
    });
    const byHost = new Map<string, { host: PickerHost; sharing: Sharing | null }>();
    for (const shared of sharedSessions) {
      if (hostById.has(shared.hostId)) continue;
      const sharing: Sharing = { origin: "team", share: shared.share };
      const entry = byHost.get(shared.hostId) ?? { host: { id: shared.hostId, name: shared.hostLabel, online: true, nativeSessions: true, multiplexer: true, attachOnly: true, sessions: [], badge: shareBadge(sharing) }, sharing };
      const session = { name: sharedSessionLabel(shared, (id) => fmt(i18n.t.teamShares.list.sharedSession, { id })), backend: "native" as const, sessionId: shared.sessionKey, attached: 0, windows: 0 };
      entry.host = { ...entry.host, sessions: [...(entry.host.sessions ?? []), session] };
      byHost.set(shared.hostId, entry);
    }
    return [...listed, ...byHost.values()];
  });
  const pickerOrigins = $derived(pickerEntries.map((entry) => entry.sharing));
  const pickerShown = $derived(pickerEntries.filter((entry) => matchesOrigin(entry.sharing, pickerOrigin)).map((entry) => entry.host));
  /** The picker lists the sessions shared now; a failed read keeps the last list. */
  function loadSharedSessions(): Promise<void> {
    return shell.refreshSharedSessions();
  }

  /**
   * View level (a host or one session a team shares with me to watch): the pane offers no input and the
   * files dock no host (`paneViewOnly`). The dock keeps its host picker, with only the hosts I may operate,
   * over an empty dock while the host it holds is view only. Sharing off: nothing here changes anything.
   */
  const viewOnlyPane = (slot: { hostId: string; sessionId?: string }): boolean => paneViewOnly(hostById.get(slot.hostId), sharedSessions, slot);
  const filesHosts = $derived(shell.feed.hosts.filter((host) => mayOperate(sharingOf(host))));
  const noFiles = new FilesDock();
  const filesShown = $derived(shell.files.hostId !== null && viewOnlyPane({ hostId: shell.files.hostId }) ? noFiles : shell.files);

  function openPicker(index: number | null, element: HTMLElement): void {
    void loadSharedSessions();
    const slot = index === null ? null : layout.slots[index];
    const rect = element.getBoundingClientRect();
    picker = {
      index,
      hostId: slot?.hostId ?? shell.feed.hosts[0]?.id ?? null,
      anchor: { x: rect.left, y: rect.bottom },
    };
  }

  dismissOnOutside(
    () => picker !== null,
    () => (picker = null),
  );

  function applyPicker(target: PickerTarget, index: number | null): void {
    shell.apply(
      pickerApply(layout, index, { hostId: target.hostId, kind: target.kind, session: target.session ?? null, ...(target.backend ? { backend: target.backend } : {}), ...(target.sessionId ? { sessionId: target.sessionId } : {}), ...(target.tmuxId ? { tmuxId: target.tmuxId } : {}) }),
    );
    picker = null;
  }

  function detach(slot: TerminalSlot): void {
    window.open(terminalWindowUrl(slot), "_blank", "noopener");
  }

  // --- reaching a pane's scrollback -----------------------------------------
  /**
   * The pane asks; this owns the network, because `@pdmux/ui` may not (`[TC-PDUI-030]`).
   *
   * ⚠ ONLY A MULTIPLEXER PANE HAS ANY OF THIS TO OFFER. A `shell` pane has no session
   * to address, and xterm is already holding its scrollback — Shift+wheel scrolls it in
   * the browser and never reaches here.
   */
  function muxSession(slot: TerminalSlot): string | null {
    return slot.kind === "shell" || !slot.session ? null : slot.session;
  }

  async function scrollback(slot: TerminalSlot, action: "enter" | "exit"): Promise<void> {
    if (slot.backend === "native") return;
    const session = muxSession(slot);
    if (!session) return;
    try {
      await terminalApi.copyMode(slot.hostId, session, action);
    } catch (cause) {
      // A refusal here is worth saying out loud: the gesture did nothing, and the pane
      // looks exactly the same either way. Branch on the code, never the message.
      const reason =
        errorCode(cause) === "MUX_NOT_FOUND"
          ? i18n.t.pdmux.pane.scrollbackNoMux
          : i18n.t.pdmux.pane.scrollbackUnavailable;
      toast.error(fmt(i18n.t.pdmux.pane.scrollbackFailed, { reason }));
    }
  }

  const sendPicture = pictureSender(terminalApi.picture, () => i18n.t.dash.terminal.picture);

  async function readHistory(
    slot: TerminalSlot,
  ): Promise<{ lines: HistoryLine[]; scrollback: boolean; screenOnly?: boolean } | null> {
    const session = muxSession(slot);
    if (!session) return null;
    try {
      return await readTerminalHistory(slot);
    } catch (cause) {
      /**
       * ⚠ SILENCE HERE COST SOMEBODY A TRIP TO ANOTHER MACHINE. The sheet used to keep the
       * local buffer and say nothing, so a refusal read as "this pane printed one screen".
       * `null` now means the ask failed, and the sheet has a line for that; the code is worth
       * a toast as well, exactly as `scrollback()` above does — same reasons, same branch.
       */
      const reason =
        errorCode(cause) === "MUX_NOT_FOUND" ? i18n.t.pdmux.pane.scrollbackNoMux : i18n.t.pdmux.pane.scrollbackUnavailable;
      toast.error(fmt(i18n.t.pdmux.history.failedToast, { reason }));
      return null;
    }
  }

  // --- dock splitter --------------------------------------------------------
  // The handle reports a delta from where the gesture STARTED, so the width it is
  // applied to has to be the width the gesture started from — adding it to the current
  // width would compound every pointer move into a runaway column.
  let dockBase: number | null = null;

  function dragDock(delta: number, commit: boolean): void {
    dockBase ??= layout.dockWidth;
    const next = setDockWidth(layout, dockBase + delta);
    if (commit) dockBase = null;
    shell.apply(next);
  }

  function toggleChat(): void {
    if (!shell.chat.open) return shell.chat.openHere();
    shell.chat.close();
    focusTerminal();
  }

  /**
   * The Git and Files buttons. While the chat lies over the column, a press asks to see that panel: the chat closes, and a
   * panel that is open already stays open instead of being switched off unseen.
   */
  function showUnderChat(open: boolean, toggle: (current: TerminalLayout) => TerminalLayout): void {
    const covered = shell.chat.open;
    if (covered) shell.chat.close();
    if (!covered || !open) shell.apply(toggle(shell.layout));
  }

  /**
   * The dock column's own split, measured as a SHARE.
   *
   * ⚠ THE DELTA IS PIXELS AND THE STATE IS A PERCENTAGE, so the column's height has
   * to be read at the moment of the drag — a share computed against a remembered
   * height drifts the instant the window is resized. `invert` on the handle means a
   * drag upward grows the panel below it, which is the file explorer.
   */
  let dockColumn = $state<HTMLElement | null>(null);
  let filesBase: number | null = null;

  function dragFilesSplit(delta: number, commit: boolean): void {
    const height = dockColumn?.getBoundingClientRect().height ?? 0;
    if (height <= 0) return;
    filesBase ??= layout.filesShare;
    const next = setFilesShare(layout, filesBase + (delta / height) * 100);
    if (commit) filesBase = null;
    shell.apply(next);
  }

  // --- files dock -----------------------------------------------------------
  /**
   * ⚠ THE LAYOUT REMEMBERS WHERE IT WAS LOOKING, and this is where that is written.
   * The store owns the fetching and knows nothing about persistence; recording it
   * here keeps "what the user is doing" in one document with the rest of the shell.
   */
  function rememberFiles(): void {
    const at = layout.filesTarget;
    if (at?.hostId === shell.files.hostId && at?.path === shell.files.path) return;
    shell.apply(setFilesTarget(layout, shell.files.hostId, shell.files.path));
  }

  function openFilesHost(hostId: string): void {
    void shell.files.openHost(hostId).then(rememberFiles);
  }

  function openFilesDir(path: string): void {
    void shell.files.openDir(path).then(rememberFiles);
  }

  function navigateFiles(input: string): void {
    void shell.files.navigate(input, shell.files.dir?.home ?? null).then(rememberFiles);
  }

  // --- commit dock ----------------------------------------------------------
  function openDockHost(hostId: string): void {
    shell.apply(setDockTarget(layout, { hostId, repo: null }));
    void shell.dock.openHost(hostId);
  }

  function openDockRepo(repoId: string): void {
    shell.apply(setDockTarget(layout, { hostId: shell.dock.hostId ?? "", repo: repoId }));
    void shell.dock.openRepo(repoId);
  }

  // --- closing a pane ------------------------------------------------------
  // The ✕ sits in a title bar between zoom and detach, all three one click apart, and
  // a mis-click used to throw away a pane the user was reading. It is cheap to undo
  // (the session survives on the host) but not free, so it asks — and the wording says
  // what does NOT happen, which is what the user actually worries about.
  let closeOpen = $state(false);
  let closing = $state.raw<{ slot: TerminalSlot; label: string } | null>(null);

  function askClose(index: number): void {
    const slot = layout.slots[index];
    if (!slot) return;
    const host = paneHosts.find((entry) => entry.id === slot.hostId);
    closing = { slot, label: slotLabel(slot, host?.name ?? slot.hostId, i18n.t.pdmux.pane.shell) };
    closeOpen = true;
  }

  function confirmClose(): void {
    if (!closing) return;
    // Another device's edit, or a sign-in, may have put another terminal there since the question.
    const index = paneCellOf(layout, closing.slot);
    if (index >= 0) shell.apply(clearSlot(layout, index));
    closing = null;
  }

  /**
   * The detail's height, resized. Same shape as the column drags: the delta is measured
   * from where the gesture started, so it must be added to the height the gesture
   * started from — adding it to the current height compounds every pointer move.
   *
   * The base falls back to the panel's measured height, because the first drag happens
   * while the panel is still content-sized and has no stored number to start from.
   */
  let detailBase: number | null = null;

  function dragDetail(delta: number, commit: boolean): void {
    detailBase ??=
      layout.dockDetailHeight ??
      Math.round(document.querySelector("[data-pdmux-detail]")?.getBoundingClientRect().height ?? 240);
    const next = setDockDetailHeight(layout, detailBase + delta);
    if (commit) detailBase = null;
    shell.apply(next);
  }

  function detachDock(): void {
    if (!shell.dock.hostId || !shell.dock.repoId) return;
    window.open(`/git/${shell.dock.hostId}/${shell.dock.repoId}`, "_blank", "noopener");
  }

  onMount(() => {
    // The dock's data lives in the shell's state, so returning from /hosts finds it
    // already pointed at a repository — re-opening it here would re-fetch that graph
    // for nothing (and lose the selected commit).
    if (shell.dock.hostId) return;
    const target = layout.dockTarget ?? { hostId: data.hosts[0]?.id ?? null, repo: null };
    if (target.hostId) void shell.dock.openHost(target.hostId, target.repo);
  });

  onMount(() => {
    // Same contract as the dock above: already pointed somewhere means a return from
    // another route, and re-opening would re-read a directory for nothing.
    // ⚠ NO FALLBACK TO THE FIRST HOST. A repository graph is the same question on any
    // host; a home directory is not, and opening somebody's files because they opened
    // a panel is a decision the panel does not get to make.
    if (shell.files.hostId) return;
    const at = layout.filesTarget;
    if (at?.hostId) void shell.files.open(at.hostId, at.path);
  });
</script>

<svelte:head><title>{i18n.t.dash.title} · PDMux</title></svelte:head>

{#snippet paneWarning()}<TerminalPaneWarning />{/snippet}

<!-- The approvals inbox. On a phone it sits in the column's head (the "servers" view); at desktop
     widths the rail holds the language and the account, and the inbox stays here. -->
{#snippet layoutMenu()}
  <LayoutPresetMenu
    presets={shell.presets}
    active={shell.activeName}
    onSwitch={(name) => shell.switchLayout(name)}
    onCreate={(label) => shell.createLayout(label)}
    onRename={(name, label) => shell.renameLayout(name, label)}
    onDelete={(name) => shell.deleteLayout(name)}
  />
{/snippet}

{#snippet inboxTool()}
  <ApprovalInbox />
{/snippet}

{#snippet paneActions(actions: TerminalPaneActionContext)}
  {#if stacked.current}
    <!-- A phone draws no pane head (the header says which session is on screen), so the pane on
         screen lends its buttons to the header; the others draw none. -->
    {#if actions.slot.id === phoneSlotId}
      <Portal to="#pdmux-phone-pane-actions">{@render paneActionButtons(actions)}</Portal>
    {/if}
  {:else}
    {@render paneActionButtons(actions)}
  {/if}
{/snippet}

{#snippet paneActionButtons(actions: TerminalPaneActionContext)}
  <TerminalPaneActions
    {actions}
    source={shell}
    compact={stacked.current}
    slim
    host={hostById.get(actions.slot.hostId)}
    canManage={data.canManage}
    gates={{ enabled: data.automationEnabled, paused: data.fleet.automationPaused }}
    now={shell.feed.now}
    onRenameSession={(slot) => { renaming = slot; renameOpen = true; }}
    onEditPresentation={(slot) => { editing = slot; presentationOpen = true; }}
  />
{/snippet}

<!-- A message that came for the pane's session, over the top of it. -->
{#snippet paneNotice(actions: TerminalPaneActionContext)}
  <PanePreview source={shell} paneSlot={actions.slot} />
{/snippet}

{#snippet paneVeil(actions: TerminalPaneActionContext)}
  <VmPaneVeil host={hostById.get(actions.slot.hostId)} elsewhere={elsewhere.has(actions.slot.hostId)} unshared={unshared.has(actions.slot.hostId)} canManage={data.canManage} now={shell.feed.now} compact={stacked.current} />
{/snippet}

{#if stacked.current}
  <PhoneTerminalHead
    current={phoneCurrent}
    pane={phonePane}
    label={phoneSlot?.label ?? ""}
    tags={phoneSlot?.tags ?? []}
    sessions={phoneSessions}
    view={shell.view}
    notice={shell.feed.error ? i18n.t.dash.feedError : shell.reconnecting ? i18n.t.dash.terminal.reconnecting : null}
    onView={(next) => selectView(shell, next)}
    onPick={(session) => void revealSession(shell, session.slot, true)}
    onAdd={(element: HTMLElement) => openPicker(null, element)}
    layouts={{ presets: shell.presets, active: shell.activeName, onSwitch: (name) => void shell.switchLayout(name) }}
  />
{/if}
<div class="pdmux pdmux-panel" data-pdmux-region="terminal">
  {#if !stacked.current}
  <TerminalToolbar
    {layout}
    {pages}
    {page}
    relayStatus={bannerStatus(shell.hostTransports, new Set(grid.filter((host) => host.online).map((host) => host.id)))}
    feedError={shell.feed.error}
    onMode={(mode: GridMode) => shell.apply(cycleMode(layout, mode))}
    onPage={paged}
    listOpen={shell.listOpen}
    onToggleSidebar={() => shell.toggleList()}
    onToggleDock={() => showUnderChat(layout.dockOpen, toggleDock)}
    onToggleFiles={() => showUnderChat(layout.filesOpen, toggleFiles)}
    chatOpen={shell.chat.open}
    chatCount={shell.inbox.sessions}
    onToggleChat={toggleChat}
    onAdd={(element: HTMLElement) => openPicker(null, element)}
    compact={stacked.current}
    trailing={inboxTool}
    {layoutMenu}
  />
  {/if}
  <TerminalGrid
    createSurface={desktopTerminalSurface}
    layout={viewLayout}
    owner={shell.paneOwner}
    slab={stacked.current ? false : slabTheme}
    onScreen={!stacked.current || shell.view === "terminal"}
    keyBar={coarse.current}
    onKeyRow={(height: number) => (shell.keyRowHeight = height)}
    keyboard={shell.keyboardOpen}
    hosts={paneHosts}
    adapter={shell.relay}
    {t}
    paneClickAction="focus"
    {paneActions}
    {paneWarning}
    {paneVeil}
    {paneNotice}
    onAssign={openPicker}
    onClose={askClose}
    onRemove={(index: number) => shell.apply(removeSlot(layout, index))}
    onZoom={(slotId: string) =>
      // Zoom means nothing when one pane already fills the screen, and writing `zoomId`
      // would put a phone's tap into the layout the user's desktop reads. A tap there is a
      // focus — which is also what raises the software keyboard.
      shell.apply(stacked.current ? focusSlot(layout, slotId) : toggleZoom(layout, slotId))}
    onFocus={(slotId: string) => shell.apply(focusSlot(layout, slotId))}
    onSwap={(from: number, to: number) => shell.apply(swapSlots(layout, from, to))}
    onDetach={detach}
    onScrollback={(slot: TerminalSlot, action: "enter" | "exit") => void scrollback(slot, action)}
    onTerminateSession={(slot: TerminalSlot) => { terminating = slot; terminateOpen = true; }}
    onSessionResolved={(slotId: string, sessionId: string) => {
      // Also the path a saved tmux pane takes when the host reopened it as native after a
      // restart: the slot drops its tmux id and is saved as the native session.
      const next = adoptNativeSession(layout, slotId, sessionId);
      if (next !== layout) shell.apply(next);
    }}
    onReadHistory={readHistory}
    resolveFiles={fileLinks?.resolveFiles}
    onOpenFile={fileLinks?.openFile}
    onPicture={sendPicture}
    {diagnostics}
    transport={shell.relayStatus}
    transportFor={(hostId: string) => shell.hostTransports[hostId] ?? "idle"}
    connectionLostFor={(hostId: string) => shell.paneCutOff(hostId)}
    readOnlyFor={viewOnlyPane}
  />
</div>

<SplitHandle invert {t} onDrag={(delta) => dragDock(delta, false)} onCommit={(delta) => dragDock(delta, true)} />

<!--
  ⚠ THIS ELEMENT IS THE DOCK REGION — it wears `data-pdmux-region="dock"` because the
  shell's LAST TRACK is placed by that name, and on a phone the same name is what the
  Git and Files tabs share. Handing it to the commit panel instead (where it used to live) left
  the column unplaced: measured on a 390px viewport, the tab showed nothing at all.

  ⚠ ONE GRID TRACK, TWO PANELS. The shell grid has five columns and the last is the
  dock; the file explorer shares it rather than taking a sixth, because a second
  resizable column would come out of the terminals' width — and the terminals are why
  anyone opened the page. Each panel toggles on its own, so an operator can watch a
  build and read the tree it is building at the same time.
-->
<div
  class="pdmux pdmux-dock-column"
  data-pdmux-region="dock"
  inert={!stacked.current && shell.chat.open}
  data-pdmux-split={!stacked.current && commitsMounted && filesMounted ? "both" : "single"}
  bind:this={dockColumn}
>
  {#if commitsMounted}
    <div
      class="pdmux-dock-slot"
      data-pdmux-dock-panel="git"
      style:flex-basis={`${!stacked.current && filesMounted ? 100 - layout.filesShare : 100}%`}
      style:display={stacked.current && shell.view !== "git" ? "none" : undefined}
    >
      <CommitDock
        dock={shell.dock}
        onScreen={!stacked.current || shell.view === "git"}
        hosts={shell.feed.hosts}
        {t}
        refsOpen={!layout.dockRefsHidden}
        detailHeight={layout.dockDetailHeight}
        onDetailResize={dragDetail}
        onHostChange={openDockHost}
        onRepoChange={openDockRepo}
        onToggleRefs={() => shell.apply(toggleDockRefs(layout))}
        onDetach={detachDock}
      />
    </div>
  {/if}

  {#if !stacked.current && commitsMounted && filesMounted}
    <SplitHandle
      axis="y"
      invert
      {t}
      onDrag={(delta) => dragFilesSplit(delta, false)}
      onCommit={(delta) => dragFilesSplit(delta, true)}
    />
  {/if}

  {#if filesMounted}
    <div
      class="pdmux-dock-slot"
      data-pdmux-dock-panel="files"
      style:flex-basis={`${!stacked.current && commitsMounted ? layout.filesShare : 100}%`}
      style:display={stacked.current && shell.view !== "files" ? "none" : undefined}
    >
      <FilesDockPanel
        files={filesShown}
        hosts={filesHosts}
        {t}
        onHostChange={openFilesHost}
        onOpenDir={openFilesDir}
        onNavigate={navigateFiles}
      />
    </div>
  {/if}
</div>

<SessionTerminateDialog bind:open={terminateOpen} slot={terminating} onTerminated={(slot) => shell.sessionTerminated(slot)} />
<SessionRenameDialog bind:open={renameOpen} slot={renaming} onRenamed={(renamed) => { const next = renameSlotSessions(layout, renamed.hostId, renamed, renamed.name); if (next !== layout) shell.apply(next); return shell.feed.refresh(); }} />
<TerminalPresentationDialog bind:open={presentationOpen} value={editingSlot} onSave={(value) => { if (editingSlot) shell.apply(setSlotPresentation(layout, editingSlot.id, value)); }} />

<ConfirmDialog
  bind:open={closeOpen}
  title={i18n.t.dash.terminal.closeTitle}
  warning={fmt(i18n.t.dash.terminal.closeWarning, { label: closing?.label ?? "" })}
  confirmLabel={i18n.t.dash.terminal.closeConfirm}
  testId="pane-close-confirm"
  onConfirm={confirmClose}
/>

{#snippet originFilter()}
  <!-- Chips only: a select's own popup would open outside the picker and close it. -->
  <OriginFilter items={pickerOrigins} bind:value={pickerOrigin} teamChoice={false} testId="picker-origin" />
{/snippet}

{#if picker}
  <TerminalTargetPicker
    hosts={pickerShown}
    filter={shownOriginFilters(pickerOrigins, pickerOrigin).length > 0 ? originFilter : undefined}
    index={picker.index}
    hostId={picker.hostId}
    taken={takenSessions}
    anchor={picker.anchor}
    {t}
    onApply={applyPicker}
    onCancel={() => (picker = null)}
  />
{/if}
