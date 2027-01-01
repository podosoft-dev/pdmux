/**
 * The shell's shared state: the live fleet, the user's layout, and the two
 * long-lived clients (terminal relay, commit dock).
 *
 * WHY IT IS NOT PAGE STATE: the host sidebar is rendered by the `(shell)` layout and
 * the terminal grid by the dashboard page, but both read ONE document — the same
 * `TerminalLayout` carries the sidebar's width and the grid's slots, and the same feed
 * draws the cards on every page in the group. Owned by a page, a navigation to
 * `/hosts` would blank the cards, drop the poll and re-seed the layout from the server
 * on the way back.
 *
 * WHY CONTEXT AND NOT A MODULE SINGLETON: module state is shared by every request
 * during SSR, so one user's fleet would render into another user's first paint. A
 * context value is created per component tree — per request on the server, once per
 * navigation-group on the client, which is exactly the lifetime the shell needs.
 */
import { getContext, setContext } from "svelte";
import { browser } from "$app/env";
import {
  clearSessionSlots,
  type CardPrefsMap,
  type CardWidget,
  type TerminalLayout,
  defaultLayout,
  mergeRemoteLayout,
  normalizeLayout,
  rebaseLayout,
  resolveSessionSlot,
  starterCells,
  moveCard,
  orderHosts,
  toggleCardCollapsed,
  toggleCardWidget,
  toggleSidebar,
} from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { hostsApi, prefsApi } from "./api";
import { LayoutRetry, adoptedLayout, namesUnknownHost } from "./layout-adopt";
import { type RevisionSaver, createRevisionSaver } from "./layout-revision";
import { type UnsavedStorage, dropUnsavedLayouts, forgetUnsavedLayout, keepUnsavedLayout, markUnsavedRefused, settleUnsaved, takeUnsavedLayouts } from "./layout-unsaved";

/** The regions a narrow screen switches between. `page` is whatever a non-dashboard
 *  route rendered, so `/hosts` and `/account` need no tab of their own. */
export type ShellView = "terminal" | "git" | "files" | "page";
import { FleetFeed } from "./fleet-feed.svelte";
import { ChatInbox } from "#lib/chat/chat-inbox.svelte.js";
import { ChatPanel } from "#lib/chat/chat-panel.svelte.js";
import { NoteCounts } from "#lib/notes/notes-counts.svelte.js";
import { FilesDock } from "./files-dock.svelte";
import { GitDock } from "./git-dock.svelte";
import { gridHosts } from "./map";
import type { GridHost, TerminalSlot } from "@pdmux/core";
import type { SharedSession } from "@pdmux/protocol/shares";
import { api } from "#lib/api.js";
import { sharedSessionHosts } from "#lib/team-shares/list-origin.js";
import {
  LAYOUT_NAME,
  type LayoutPreset,
  layoutPresets,
  mergeHostPrefs,
  pickLayout,
  readCachedLayout,
  rememberActiveLayout,
  writeCachedLayout,
  clearCachedLayout,
  rememberedLayout,
} from "./layout-store";
import type { LayoutNotice } from "./fleet-events";
import { type HostsFrom, sameSet } from "./listed-hosts";
import { TerminalRelay, defaultRelayUrl, type RelayMessages, type RelayStatus } from "./terminal-relay";
import { TransportLoss } from "./server-connection.svelte";
import type { ElsewhereHosts, FleetSettingsView, HostView, LayoutSet, PrefsView } from "./types";

/** What the server load hands the shell, plus the wording the app owns. */
export interface ShellSeed {
  hosts: HostView[];
  /**
   * False when the host request failed, so `hosts: []` means "unknown" and not
   * "empty". Load-bearing: the layout is hydrated against this list, and reading a
   * failed request as an empty fleet drops every slot (`normalizeLayout`).
   */
  hostsOk?: boolean;
  /** What `hosts` belongs to, on the desktop app. */
  hostsFrom?: HostsFrom | null;
  prefs: PrefsView;
  /** False when the prefs request failed — then, and only then, the cache speaks. */
  prefsOk?: boolean;
  /** Keys this device's choice of layout (`rememberActiveLayout`). */
  userId?: string;
  /** The layout this device chose; null or a deleted one opens the default. */
  activeLayout?: string | null;
  /** Where an edit a closed page could not be sure was saved is kept: the browser's localStorage; a test passes its own. */
  storage?: UnsavedStorage;
  fleet: FleetSettingsView;
  /**
   * Relay notices are user-facing text, so they come from the app's i18n. A function, so a
   * locale switch reaches the next notice without re-creating the relay.
   */
  relayMessages: Partial<RelayMessages> | (() => Partial<RelayMessages>);
  /** A program in a terminal copied this text (`terminal-clipboard.ts`). */
  onClipboard?: (text: string) => void;
  /** Team sharing is on: the shared sessions are read with every host read. */
  teamSharing?: boolean;
  /** The native sessions a team shares on their own (`GET /shares/sessions`), read with the hosts. */
  sharedSessions?: SharedSession[];
  /** False when that read failed: then the panes on hosts it would have named are kept, not dropped. */
  sharedSessionsOk?: boolean;
}

/**
 * The hosts a layout may hold panes on: my host list, and the hosts a team reaches me only through a
 * session it shares. Without the second, a pane opened through a shared session was dropped on reload.
 */
export function layoutHosts(hosts: readonly HostView[], sharedSessions: readonly SharedSession[]): GridHost[] {
  return [...gridHosts(hosts), ...sharedSessionHosts(sharedSessions, new Set(hosts.map((host) => host.id)))];
}

/** The hosts of other workspaces as the grid draws them: named, not reachable from here, and not broken. */
function elsewhereHosts(elsewhere: ElsewhereHosts | undefined, listed: readonly HostView[]): GridHost[] {
  const known = new Set(listed.map((host) => host.id));
  return (elsewhere?.hosts ?? []).flatMap(({ id, name }) => (known.has(id) ? [] : [{ id, name: name ?? "", online: false, elsewhere: true }]));
}

/**
 * The first layout: what the server has for this user, else the cached one, else the
 * starter arrangement seeded from the fleet. `normalizeLayout` is what makes this safe —
 * a corrupt row or a slot on a host that no longer exists becomes an empty cell instead
 * of a broken page.
 *
 * `fresh` reports that the starter arrangement was used, i.e. NOTHING was stored. The
 * constructor writes that one case back, because a fallback nobody persists is a screen
 * the user cannot keep — and it is keyed on "nothing stored" rather than "every cell is
 * empty" so a grid the user deliberately emptied is not re-seeded on every load.
 */
export function initialLayout(seed: ShellSeed): { layout: TerminalLayout; fresh: boolean; name: string; revision: number | null; stored: unknown } {
  /**
   * Server first, and the cache ONLY when the server could not be asked.
   *
   * Measured: with the saved row deleted, a stale cache restored 27 cells and a dock the
   * user had closed — and the write-back below then put that back on the server. A cache
   * that can outvote the source of truth is not a cache.
   */
  const cached = browser && seed.prefsOk === false ? readCachedLayout(window.localStorage) : null;
  const picked = pickLayout(seed.prefs, seed.activeLayout ?? null);
  const stored = picked?.payload ?? cached;
  const hosts = gridHosts(seed.hosts);
  /**
   * A failed host request must not read as an empty fleet — that drops every slot and
   * the first interaction afterwards saves the emptied grid. See `normalizeLayout`.
   */
  // Nor the list of a signed-out desktop app with the account's layouts: both were asked at once.
  const elsewhere = seed.prefs?.elsewhere;
  // Nor the list of one workspace with what another one says is elsewhere.
  const oneConnection = !elsewhere || elsewhere.connection === seed.hostsFrom?.connection;
  const fleetKnown = seed.hostsOk !== false && sameSet(seed.hostsFrom ?? null, seed.prefs?.layoutSet) && oneConnection;
  const unsure = (elsewhere?.unsure ?? []).map((id): GridHost => ({ id, name: id, online: false }));
  const hydrated = normalizeLayout(stored ?? defaultLayout(), [...layoutHosts(seed.hosts, seed.sharedSessions ?? []), ...elsewhereHosts(elsewhere, seed.hosts), ...unsure], {
    fleetKnown: fleetKnown && seed.sharedSessionsOk !== false,
  });
  return {
    layout: {
      ...hydrated,
      slots: stored ? hydrated.slots : starterCells(hosts),
      cards: mergeHostPrefs(hydrated.cards, seed.prefs?.hostPrefs),
    },
    // Nothing stored AND no fleet to seed from is not a starter arrangement worth
    // keeping — persisting it would make an outage the user's saved empty screen,
    // and "nothing stored" is what lets the real one seed on the next good load.
    fresh: !stored && fleetKnown,
    name: picked?.name ?? LAYOUT_NAME,
    revision: typeof picked?.revision === "number" ? picked.revision : null,
    // The row as stored, for the list of saves that landed on it (`settleUnsaved`).
    stored: picked?.payload,
  };
}

export class ShellState {
  readonly feed: FleetFeed;
  /**
   * The native sessions a team shares on their own, read with every host read when team sharing is on
   * (`FleetFeed` `alongside`): the grid draws hosts reached only through them, and a session shared higher
   * than its host decides its pane's level. A failed read keeps the last list: it is not a share that ended.
   */
  sharedSessions = $state<SharedSession[]>([]);
  private sharedSessionsOk = true;
  private readonly teamSharing: boolean;

  /** The hosts the grid and the layout know: my host list and the hosts reached only through shared sessions. */
  get gridHosts(): GridHost[] {
    return layoutHosts(this.feed.hosts, this.sharedSessions);
  }

  private elsewhere = $state<ElsewhereHosts | undefined>(undefined);
  /** The hosts of the account's other workspaces that the layouts have panes on. */
  get elsewhereHosts(): GridHost[] {
    return elsewhereHosts(this.elsewhere, this.feed.hosts);
  }

  private noteElsewhere(prefs: PrefsView | undefined): void {
    this.elsewhere = prefs?.elsewhere;
    this.feed.listed.noteLayouts(prefs);
  }

  /** Read the shared sessions now (the picker opening), outside the feed's own cadence. */
  async refreshSharedSessions(): Promise<void> {
    if (!this.teamSharing) return;
    (await this.readSharedSessions())();
  }

  private async readSharedSessions(): Promise<() => void> {
    try {
      const { sessions } = await api.get<{ sessions: SharedSession[] }>("/shares/sessions");
      return () => {
        this.sharedSessions = sessions;
        this.sharedSessionsOk = true;
      };
    } catch {
      return () => {
        this.sharedSessionsOk = false;
      };
    }
  }
  /** Unread session notes, for the session rows and menus (`docs/SESSION-NOTES.md`). */
  readonly notes = new NoteCounts();
  private stopNotes: (() => void) | null = null;
  /** What this person has not seen of the sessions' messages (`docs/SESSION-NOTES.md`). */
  readonly inbox = new ChatInbox();
  /**
   * The chat panel beside the terminals, of the person whose terminals are on screen (`paneOwner`).
   *
   * ⚠ EACH PERSON HAS ONE. The desktop app signs in and out without loading the page again, and this computer's
   * sessions are everybody's: in one panel, what somebody wrote and had not sent stood in the box of whoever
   * signed in next. It is there again when its writer is. Signed out is a set of its own, so what was written
   * there is shown to nobody who signs in.
   */
  chat = $state.raw(new ChatPanel());
  /** By `layoutSet`. */
  private readonly chats = new Map<LayoutSet | undefined, ChatPanel>();
  private stopInbox: (() => void) | null = null;
  readonly dock = new GitDock();
  readonly files = new FilesDock();
  readonly relay: TerminalRelay;
  /** Usage providers the fleet reports; the cards render a row per provider. */
  readonly providers: readonly string[];

  /**
   * True between `SHELL_STACK_MAX_WIDTH` and `SHELL_OVERLAY_MAX_WIDTH`, where the list and the
   * docks open over the terminals. The layout writes it from a media query.
   */
  overlay = $state(false);
  /**
   * Whether the list floats open in the overlay range. Not saved: the saved `sidebarOpen` is a
   * wide window's choice, and a narrow window starts with its terminals uncovered.
   */
  listFloating = $state(false);
  /**
   * A software keyboard is open (the layout's `visualViewport` sensor). The terminal page passes it
   * to its panes, which keep their rows while it is up: opening the keyboard to type must not
   * resize a session that other screens are showing too.
   */
  keyboardOpen = $state(false);
  /**
   * The drawn height of the terminal's key row, 0 while there is none. The terminal page writes it
   * from its grid, and the layout keeps its toasts above the row (`toastOffsets`).
   */
  keyRowHeight = $state(0);
  layout = $state<TerminalLayout>(defaultLayout());
  relayStatus = $state<RelayStatus>("idle");
  /** Each host's own transport state, for its panes — see `TerminalRelay.onHostStatus`. */
  hostTransports = $state<Record<string, RelayStatus>>({});
  /** Hosts whose terminal socket has been away for longer than a blip — their panes are covered. */
  readonly transportLoss = new TransportLoss();
  /**
   * Which region a narrow screen is showing.
   *
   * Deliberately NOT part of `TerminalLayout`: that document is persisted per user and
   * shared across devices, so a phone's current tab would travel to a desktop that has
   * no tabs, and every tap would put a write on the wire. It is per device and per
   * visit; the browser's history is what makes it survive a Back press.
   *
   * Defaults to the terminals — the reason someone opens this app on a phone.
   */
  view = $state<ShellView>("terminal");

  /**
   * A terminal number on a host card was pressed: the dashboard brings that cell on screen.
   * A request rather than a layout write because a narrow screen answers it with its local
   * cursor (which must not travel to other devices); `seq` lets the same number be pressed twice.
   */
  paneRequest = $state<{ index: number; seq: number } | null>(null);

  /**
   * The saved layouts, for the menu that switches between them. Each is a live arrangement:
   * an edit saves into the one this screen shows (`activeName`).
   */
  presets = $state<LayoutPreset[]>([]);
  /** The layout this screen shows. Per device (`rememberActiveLayout`), not per account. */
  activeName = $state(LAYOUT_NAME);
  /**
   * Counts the times the layout on screen was deleted elsewhere and this screen moved to the
   * built-in one. The terminal page says so once per count (the shell has no words of its own).
   */
  layoutGone = $state(0);
  /**
   * This page's id on every layout write (`x-pdmux-writer`). The change notice for a write
   * comes back to the screen that made it too, and that one is ignored: it is already drawn.
   */
  readonly writer: string = browser ? crypto.randomUUID() : "";
  private readonly userId: string;
  /**
   * The set of layouts on screen (the desktop app keeps one for the account and one for signed out);
   * undefined on a server. Every write names the set of the read it was made on.
   */
  private layoutSet = $state<LayoutSet | undefined>(undefined);
  /**
   * Whose terminals the panes are (`TerminalGrid` `owner`): each person signed in to the desktop app has a set.
   * It changes in the same draw as the layout. Another workspace of one person is the same owner.
   */
  get paneOwner(): string | undefined {
    return this.layoutSet;
  }
  /** The fleet read that follows a change of set. */
  private setRead: Promise<void> = Promise.resolve();
  private stopLayoutEvents: (() => void) | null = null;
  private stopLayoutRecover: (() => void) | null = null;
  /** A layout read that failed is made again, so the next edit does not save what this screen had before the gap. */
  private readonly layoutRetry = new LayoutRetry(() => void this.rereadLayouts(null));
  /** Bumped by every layout taken in from the server, so a host read that left before the latest one does not prune it. */
  private adoptions = 0;
  /** Bumped by every switch, so a re-read that a switch overtook does not land. */
  private layoutEpoch = 0;
  /** A new layout is being made: an edit meanwhile belongs to it, not to the one it was made from. */
  private creating = false;

  private readonly saver: RevisionSaver;
  /** `layout-unsaved.ts`: null outside a browser. */
  private readonly storage: UnsavedStorage;
  /** The host card settings of the last prefs read, for a layout a refused save answered with. */
  private hostPrefs: Record<string, Record<string, unknown>> | undefined;

  constructor(seed: ShellSeed) {
    this.teamSharing = seed.teamSharing === true;
    this.sharedSessions = seed.sharedSessions ?? [];
    this.sharedSessionsOk = seed.sharedSessionsOk !== false;
    this.feed = new FleetFeed({
      initialHosts: seed.hosts,
      initialFrom: seed.hostsFrom ?? null,
      onOrganizationMoved: () => void this.rereadLayouts(null),
      heartbeatSec: seed.fleet.heartbeatSec,
      ...(this.teamSharing ? { alongside: () => this.readSharedSessions() } : {}),
    });
    this.noteElsewhere(seed.prefs);
    this.providers = seed.fleet.usageProviders;
    this.relay = new TerminalRelay({
      url: browser ? defaultRelayUrl(window.location) : "",
      messages: seed.relayMessages,
      ...(seed.onClipboard ? { onClipboard: seed.onClipboard } : {}),
      onStatus: (status: RelayStatus) => (this.relayStatus = status),
      onHostStatus: (hostId: string, status: RelayStatus) => {
        this.hostTransports = { ...this.hostTransports, [hostId]: status };
        this.transportLoss.note(hostId, status);
      },
    });
    const initial = initialLayout(seed);
    this.layout = initial.layout;
    this.activeName = initial.name;
    this.userId = seed.userId ?? "";
    this.presets = layoutPresets(seed.prefs);
    this.hostPrefs = seed.prefs?.hostPrefs;
    this.layoutSet = seed.prefs?.layoutSet;
    const storage = seed.storage !== undefined ? seed.storage : browser ? window.localStorage : null;
    this.storage = storage;
    this.saver = createRevisionSaver({
      onError: (cause: unknown) => {
        // Deleted on another screen before this save landed: the API refuses to create it again.
        if (cause instanceof ApiError && cause.code === "LAYOUT_NOT_FOUND") void this.layoutLost();
        // Not answered (the server is away): the edit stays and is saved on top of what the next read finds.
        else if (!(cause instanceof ApiError)) this.layoutRetry.failed();
      },
      name: () => this.activeName,
      current: () => this.layout,
      show: (next: TerminalLayout) => {
        this.layout = next;
      },
      remote: (payload: unknown) => this.remoteLayout(payload),
      // Not while a layout is being made: the edit waits for the new one (`createLayout`).
      reread: () => {
        if (!this.creating) void this.rereadLayouts(null);
      },
      onSaved: (name: string) => forgetUnsavedLayout(storage, this.userId, name, this.writer),
      layoutSet: () => this.layoutSet,
      setChanged: () => void this.rereadLayouts(null),
      keep: (record) => keepUnsavedLayout(storage, { ...record, userId: this.userId, page: this.writer, at: Date.now() }),
      refused: (record) => markUnsavedRefused(storage, this.userId, this.writer, record),
      save: async (name: string, next: TerminalLayout, baseRevision: number | null, set?: LayoutSet) => {
        writeCachedLayout(storage, next);
        // Read at write time: a switch flushes first, so a pending edit lands in the layout it was made in.
        const body = next as unknown as Record<string, unknown>;
        return set ? prefsApi.putLayout(name, body, this.writer, baseRevision, set) : prefsApi.putLayout(name, body, this.writer, baseRevision);
      },
    });
    this.saver.synced(initial.layout, initial.revision);
    // An edit a closed page could not be sure was saved (a reload within the debounce): done if it
    // landed, else put on top of what the server has now.
    if (seed.prefsOk !== false) this.takeKept(initial.revision, initial.stored);
    if (browser && initial.fresh) this.saver.queue(initial.layout);
  }

  /**
   * Whether this host's panes are cut off: the server is unreachable, or this host's terminal
   * socket has been away past the grace. Either way a keystroke would go nowhere.
   */
  paneCutOff(hostId: string): boolean {
    // No terminal of another workspace opens from here, and its pane says why: nothing was lost.
    return !this.feed.connection.online || (this.transportLoss.lost[hostId] === true && !this.elsewhereHosts.some((host) => host.id === hostId));
  }

  /** Whether a terminal that can open from here is reconnecting; one of another workspace never opens, and is no fault. */
  get reconnecting(): boolean {
    const elsewhere = new Set(this.elsewhereHosts.map((host) => host.id));
    return Object.entries(this.hostTransports).some(([hostId, status]) => status === "reconnecting" && !elsewhere.has(hostId));
  }

  /** Every layout mutation goes through here so persistence can never be forgotten. */
  apply(next: TerminalLayout): void {
    this.layout = next;
    this.saver.queue(next);
  }

  syncSessions(): void {
    const hosts = gridHosts(this.feed.hosts);
    const slots = this.layout.slots.map(slot => slot ? resolveSessionSlot(slot, hosts) : null);
    if (slots.some((slot, index) => slot !== this.layout.slots[index])) this.apply({ ...this.layout, slots });
  }

  /**
   * A session was ended from this screen: close the panes on it and drop its row, then read the
   * fleet again. Both go first, so a refresh that fails or takes long does not leave them on screen.
   */
  async sessionTerminated(slot: TerminalSlot): Promise<void> {
    const next = clearSessionSlots(this.layout, slot);
    if (next !== this.layout) this.apply(next);
    this.feed.sessionEnded(slot);
    await this.feed.refresh();
  }

  /**
   * Delete a host, then make the screen stop pretending it is there.
   *
   * WHY IT IS THE SHELL'S JOB AND NOT THE ASKING SCREEN'S: removal is more than a
   * request. The API takes the host's tokens with it and closes the agent's socket
   * (`4004 host deleted`), so a pane still pointed at that host would sit in the grid
   * claiming to be connected to a machine this server will now refuse — and the fleet
   * and the layout are both owned here, by the one object both callers share (the
   * card's own menu in the sidebar, and the host list's row menu).
   *
   * The feed is refreshed BEFORE the layout is pruned, because "which hosts exist" is
   * the input to that decision.
   */
  /** Answers the names of the credentials that may still be on the machine. */
  async removeHost(hostId: string): Promise<string[]> {
    const { credentialsLeft } = await hostsApi.remove(hostId);
    this.feed.listed.noteRemoved(hostId);
    await this.feed.refresh();
    this.pruneLayout();
    return credentialsLeft ?? [];
  }

  /**
   * Demote every slot whose host is gone to an empty cell.
   *
   * `normalizeLayout` is the same guard that runs on load, so a host deleted in
   * another tab already resolves this way on the next visit — this applies the rule
   * the moment the fleet changes instead. It preserves the ids of the slots it keeps,
   * which is what stops the surviving panes from re-mounting (and dropping their
   * terminals) every time a host is removed.
   *
   * No change, no write: `apply` persists, and a debounced PUT for an identical
   * document is a request that buys nothing.
   */
  private pruneLayout(): void {
    // Only prune against a fleet we actually read. `feed.refresh()` keeps the previous
    // list when a poll fails, so an error here means the list may be a stale `[]` from
    // a failed seed — and pruning against that empties the grid permanently.
    // A host the desktop app only does not list now keeps its panes (`ListedHosts`).
    const away = this.layout.slots.flatMap((slot) =>
      slot && !this.feed.listed.gone(slot.hostId, this.layoutSet) ? [{ id: slot.hostId, name: slot.hostId, online: false }] : []);
    const next = normalizeLayout(this.layout, [...this.gridHosts, ...away], {
      fleetKnown: this.feed.error === null && this.sharedSessionsOk,
    });
    const shape = (layout: TerminalLayout): string =>
      JSON.stringify([layout.slots, layout.zoomId, layout.focusId, layout.page]);
    if (shape(next) === shape(this.layout)) return;
    this.apply(next);
  }

  toggleWidget(hostId: string, widget: CardWidget): void {
    this.writeCard(hostId, toggleCardWidget(this.layout.cards, hostId, widget));
  }

  toggleCollapsed(hostId: string): void {
    this.writeCard(hostId, toggleCardCollapsed(this.layout.cards, hostId));
  }

  /** The column as this user arranged it (per user; the organisation's order is the fallback). */
  get orderedHosts(): HostView[] {
    return orderHosts(this.feed.hosts, this.layout.cards);
  }

  /**
   * Move a card in the column, `from`/`to` being positions as drawn. Every card gets a
   * position (see `moveCard`), and only the rows whose position changed are written.
   */
  moveCard(from: number, to: number): void {
    const ids = this.orderedHosts.map((host) => host.id);
    const { map, changed } = moveCard(this.layout.cards, ids, from, to);
    if (!changed.length) return;
    this.apply({ ...this.layout, cards: map });
    for (const hostId of changed) {
      void prefsApi.putHostPref(hostId, (map[hostId] ?? {}) as Record<string, unknown>).catch(() => {
        // As in `writeCard`: the layout save carries the same order moments later.
      });
    }
  }

  /** Whether the session list is on screen at a desktop width: floating, or beside the terminals. */
  get listOpen(): boolean {
    return this.overlay ? this.listFloating : this.layout.sidebarOpen;
  }

  /** The toolbar's list button: floats the list in the overlay range, otherwise the saved column. */
  toggleList(): void {
    if (this.overlay) this.listFloating = !this.listFloating;
    else this.apply(toggleSidebar(this.layout));
  }

  revealPane(index: number): void {
    this.paneRequest = { index, seq: (this.paneRequest?.seq ?? 0) + 1 };
  }

  /**
   * Adopt a new card map and push the one row that changed.
   *
   * The per-host row is the authoritative copy for a single card, so it is written
   * immediately rather than waiting for the debounced whole-layout save. It carries the
   * WHOLE row — widgets and fold together — because `PUT /prefs/hosts/:id` replaces the
   * stored object rather than merging into it.
   */
  private writeCard(hostId: string, cards: CardPrefsMap): void {
    this.apply({ ...this.layout, cards });
    void prefsApi.putHostPref(hostId, (cards[hostId] ?? {}) as Record<string, unknown>).catch(() => {
      // A failed preference write is not worth interrupting the screen for; the
      // layout save carries the same value moments later.
    });
  }

  /**
   * Wake the transport when the tab is looked at again.
   *
   * ⚠ A PHONE DOES NOT TELL THE PAGE IT IS GOING TO SLEEP, IT JUST STOPS RUNNING IT. Timers
   * freeze, the socket dies quietly, and nothing on screen changes — so the pane the operator
   * left running shows its last frame and reads as a session that stalled. `pageshow` covers
   * iOS restoring the page from its cache (where no `visibilitychange` fires at all) and
   * `visibilitychange` covers the ordinary return to the tab.
   */
  private readonly wake = (): void => {
    if (document.visibilityState !== "visible") return;
    this.relay.wake();
  };

  /**
   * Another screen changed one of this user's layouts (or the stream reconnected: `null`).
   *
   * The ARRANGEMENT of the layout on screen is taken from the server and this screen's VIEW
   * STATE is kept (`mergeRemoteLayout`). Nothing is saved back: the server already has it.
   * An edit this screen has not saved yet is put on top of the newer layout and saved on its
   * revision (`rebaseLayout`, `layout-revision.ts`), so a pane the other screen added stays; this
   * page's own notices are ignored because they are already on screen.
   */
  private readonly layoutChanged = (notice: LayoutNotice | null): void => {
    if (notice?.writer && notice.writer === this.writer) return;
    void this.rereadLayouts(notice);
  };

  private async rereadLayouts(notice: LayoutNotice | null): Promise<void> {
    const epoch = this.layoutEpoch;
    let prefs: PrefsView;
    try {
      prefs = await prefsApi.read();
    } catch {
      // ⚠ NOT "the next notice reads again". The stream can stay open through a short loss, so no
      // `ready` follows it, and the notice this read answered is spent: the layout another screen
      // saved meanwhile was never read, and this screen's next edit saved the one it had before
      // (2026-12-15). Read again, later each time, and when the server answers again (`start`).
      this.layoutRetry.failed();
      return;
    }
    this.layoutRetry.succeeded();
    if (epoch !== this.layoutEpoch) return;
    // Before anything is compared by name: both sets use the same names.
    if (prefs.layoutSet !== this.layoutSet) return this.showSet(prefs);
    this.noteElsewhere(prefs);
    this.presets = layoutPresets(prefs);
    const current = prefs.layouts.find((entry) => entry.name === this.activeName);
    if (!current && this.activeName !== LAYOUT_NAME) {
      // Deleted on another screen: this one moves to the built-in layout, and drops the edit it
      // had pending (the API would refuse it anyway).
      this.saver.reset();
      this.showLayout(LAYOUT_NAME, prefs);
      this.layoutGone += 1;
      return;
    }
    if (!current) return;
    if (notice && notice.name !== this.activeName) return;
    this.hostPrefs = prefs.hostPrefs;
    // An edit not saved yet (waiting for its debounce, made during a loss) is put on top of the
    // newer layout and saved on its revision (`rebaseLayout`): a pane another screen added stays.
    if (this.saver.pending()) {
      this.saver.rebase(this.remoteLayout(current.payload), current.revision ?? null);
      return;
    }
    this.adopt(current.payload, prefs, current.revision ?? null);
  }

  /** A stored payload as this screen shows it: every pane kept, the host cards from the prefs. */
  private remoteLayout(payload: unknown): TerminalLayout {
    // Every pane is kept: this screen's host list may be older than the layout (`adoptedLayout`).
    const remote = adoptedLayout(payload);
    return { ...remote, cards: mergeHostPrefs(remote.cards, this.hostPrefs) };
  }

  /** Take the arrangement of `payload` and keep this screen's view state. */
  private adopt(payload: unknown, prefs: PrefsView, revision: number | null): void {
    this.hostPrefs = prefs.hostPrefs;
    this.noteElsewhere(prefs);
    const remote = this.remoteLayout(payload);
    const adoption = ++this.adoptions;
    if (namesUnknownHost(remote, this.gridHosts)) void this.pruneAfterHostRead(adoption);
    const merged = mergeRemoteLayout(this.layout, remote);
    if (merged !== this.layout) this.layout = merged;
    this.saver.synced(remote, revision);
  }

  /**
   * A pane on a host this screen did not know is dropped only on a host list read AFTER the
   * layout that names it: a host added a moment ago is on that list and its pane stays; a host
   * deleted where nothing pruned this layout (another screen showing another layout, the API) is
   * not, and the layout is saved without it, or it came back on every load.
   *
   * ⚠ Not on a read that failed: `pruneLayout` keeps every pane then. And not when another
   * layout was taken in, or another one shown, while the hosts were read: that read may have
   * left before the newer layout was read, and the newer one's own read decides.
   */
  private async pruneAfterHostRead(adoption: number): Promise<void> {
    const epoch = this.layoutEpoch;
    await this.feed.refresh();
    if (adoption !== this.adoptions || epoch !== this.layoutEpoch) return;
    // The desktop app signed in or out between the two reads: the layouts on screen may be the ones left behind.
    if (!this.feed.listed.belongsTo(this.layoutSet)) await this.readOwnSet().catch(() => null);
    else this.pruneLayout();
  }

  /**
   * The app signed in or out: the layouts read are the other set's. The edit pending on the old set is
   * dropped, kept copies too, and the screen shows the layout this device chose in the new set.
   */
  private showSet(prefs: PrefsView): void {
    this.showChatOf(prefs.layoutSet);
    this.layoutSet = prefs.layoutSet;
    this.saver.reset();
    dropUnsavedLayouts(this.storage, this.userId, this.layoutSet);
    clearCachedLayout(this.storage);
    this.presets = layoutPresets(prefs);
    const chosen = rememberedLayout(this.userId, this.layoutSet);
    this.showLayout(prefs.layouts.find((entry) => entry.name === chosen)?.name ?? LAYOUT_NAME, prefs);
    this.setRead = this.readFleetAgain();
  }

  /** The panel of the person who signed in or out; the one left behind is closed and keeps only its boxes. */
  private showChatOf(set: LayoutSet | undefined): void {
    this.chats.set(this.layoutSet, this.chat);
    this.chat.leave();
    this.chat.place = null;
    this.chat = this.chats.get(set) ?? new ChatPanel();
  }

  /**
   * The saved layouts of the set on screen. Null when the answer is not one: another read showed a
   * layout meanwhile, or the app signed in or out, and then the new set is shown instead.
   */
  private async readOwnSet(): Promise<PrefsView | null> {
    const epoch = this.layoutEpoch;
    const prefs = await prefsApi.read();
    if (epoch !== this.layoutEpoch) return null;
    if (prefs.layoutSet === this.layoutSet) return prefs;
    this.showSet(prefs);
    return null;
  }

  /**
   * The desktop app signed in or out (`DesktopSession`): everything that came from the server is read
   * again, and what was the server's leaves the screen. Layouts first, so its panes go before its hosts.
   */
  async signInChanged(): Promise<void> {
    const set = this.layoutSet;
    await this.rereadLayouts(null);
    // A change of set reads them itself (`showSet`); the account's own first sign-in keeps the set.
    await (set === this.layoutSet ? this.readFleetAgain() : this.setRead);
  }

  /**
   * What is on screen belongs to another connection of the desktop app (`DesktopSession` `reload`). Without a
   * sign-in or a sign-out that is another workspace, or its server is back: which hosts are only elsewhere is
   * then another answer, and ⚠ THE LAYOUTS ARE READ BEFORE THE HOSTS, or the new list is held against the old one.
   */
  async followConnection(signInChanged: boolean, reloadPage: () => Promise<unknown>): Promise<void> {
    await (signInChanged ? this.signInChanged() : this.rereadLayouts(null));
    await reloadPage();
    await this.feed.refresh();
  }

  private async readFleetAgain(): Promise<void> {
    await this.feed.refresh();
    if (this.feed.error === null) this.closeGoneHosts();
    // The counts and notices, as after a stream that lost some.
    this.feed.announce();
  }

  /** Close what still points at a host that is no longer listed: its commits, its files, its chat. */
  private closeGoneHosts(): void {
    const known = new Set(this.gridHosts.map((host) => host.id));
    if (this.dock.hostId && !known.has(this.dock.hostId)) void this.dock.openHost(null);
    if (this.files.hostId && !known.has(this.files.hostId)) this.files.close();
    if (this.chat.target && !known.has(this.chat.target.hostId)) this.chat.close();
  }

  /** A write of a layout, named with the set on screen; refused for the other set, the layouts are read again. */
  private async onSet<T>(write: (set: LayoutSet | undefined) => Promise<T>): Promise<T> {
    try {
      return await write(this.layoutSet);
    } catch (cause) {
      if (isOtherSet(cause)) void this.rereadLayouts(null);
      throw cause;
    }
  }

  private showLayout(name: string, prefs: PrefsView): void {
    this.layoutEpoch += 1;
    this.saver.reset();
    this.activeName = name;
    rememberActiveLayout(this.userId, name, this.layoutSet);
    const entry = prefs.layouts.find((candidate) => candidate.name === name);
    this.adopt(entry?.payload ?? null, prefs, entry?.revision ?? null);
    if (entry) this.takeKept(entry.revision ?? null, entry.payload);
  }

  /**
   * This person's kept edits of the layout on screen (`layout-unsaved.ts`): one whose save landed
   * is done; one that did not goes on top of the layout just taken in and is saved.
   */
  private takeKept(revision: number | null, stored: unknown): void {
    let changed = false;
    for (const record of takeUnsavedLayouts(this.storage, this.userId, this.activeName, Date.now(), this.layoutSet)) {
      if (settleUnsaved(record, this.layout, revision, stored) === "landed") continue;
      this.layout = rebaseLayout(record.base, record.edit, this.layout);
      changed = true;
    }
    if (changed) this.saver.queue(this.layout);
  }

  /** Show another saved layout. The edit pending on the one on screen is saved into it first. */
  async switchLayout(name: string): Promise<void> {
    if (name === this.activeName) return;
    this.saver.flush();
    const prefs = await this.readOwnSet();
    if (!prefs) return;
    this.presets = layoutPresets(prefs);
    if (!prefs.layouts.some((entry) => entry.name === name)) return;
    this.showLayout(name, prefs);
  }

  /** Save what is on screen as a new layout and show it from now on. */
  async createLayout(label: string): Promise<void> {
    this.saver.flush();
    const sent = this.layout;
    const before = this.saver.base();
    // ⚠ The saver holds no base meanwhile, so an edit made while the new layout is being made is
    // not saved into the old one; it was dropped by the reset below and the new row never had it.
    this.saver.reset();
    this.creating = true;
    const set = this.layoutSet;
    let created: Awaited<ReturnType<typeof prefsApi.createLayout>>;
    try {
      created = await this.onSet(() => prefsApi.createLayout(label, sent as unknown as Record<string, unknown>, this.writer, set));
    } catch (cause) {
      // Not made: the screen stays on its layout, and an edit made meanwhile is saved there.
      if (set !== this.layoutSet) throw cause;
      if (before) this.saver.synced(before.layout, before.revision);
      if (this.layout !== sent) this.saver.queue(this.layout);
      throw cause;
    } finally {
      this.creating = false;
    }
    // The app signed in or out while it was made: the new layout belongs to the set left behind.
    if (set !== this.layoutSet) return;
    this.layoutEpoch += 1;
    this.saver.reset();
    this.saver.synced(sent, created.revision ?? null);
    this.activeName = created.name;
    rememberActiveLayout(this.userId, created.name, this.layoutSet);
    if (this.layout !== sent) this.saver.queue(this.layout);
    await this.refreshPresets();
  }

  async renameLayout(name: string, label: string): Promise<void> {
    await this.onSet((set) => prefsApi.renameLayout(name, label, this.writer, set));
    await this.refreshPresets();
  }

  /** Delete a saved layout; a screen showing it moves to the default. */
  async deleteLayout(name: string): Promise<void> {
    await this.onSet((set) => prefsApi.deleteLayout(name, this.writer, set));
    const prefs = await this.readOwnSet();
    if (!prefs) return;
    this.presets = layoutPresets(prefs);
    if (name === this.activeName) this.showLayout(LAYOUT_NAME, prefs);
  }

  /** A save was refused because the layout is gone: show the built-in one and say so once. */
  private async layoutLost(): Promise<void> {
    if (this.activeName === LAYOUT_NAME) return;
    this.saver.reset();
    let prefs: PrefsView | null;
    try {
      prefs = await this.readOwnSet();
    } catch {
      prefs = { layouts: [], hostPrefs: {} };
    }
    if (!prefs) return;
    this.presets = layoutPresets(prefs);
    this.showLayout(LAYOUT_NAME, prefs);
    this.layoutGone += 1;
  }

  private async refreshPresets(): Promise<void> {
    try {
      const prefs = await this.readOwnSet();
      if (prefs) this.presets = layoutPresets(prefs);
    } catch {
      // The menu catches up on the next change notice.
    }
  }

  start(): void {
    this.stopNotes = this.notes.listen(this.feed);
    this.stopInbox = this.inbox.listen(this.feed);
    this.feed.start();
    this.stopLayoutEvents = this.feed.onLayoutChanged(this.layoutChanged);
    // Back after a loss: what other screens saved meanwhile is read before this one saves anything.
    this.stopLayoutRecover = this.feed.connection.onRecover(() => void this.rereadLayouts(null));
    if (browser) {
      window.addEventListener("pageshow", this.wake);
      window.addEventListener("pagehide", this.leave);
      document.addEventListener("visibilitychange", this.wake);
    }
  }

  /**
   * The page is closing (or going into the back-forward cache) with an edit not saved yet: save
   * it now, and keep it with the layout and revision it was made on and whether that save left,
   * so the next load can tell a save that landed from one that did not (`settleUnsaved`). A save
   * that is stored forgets it (`onSaved`).
   */
  private readonly leave = (): void => {
    if (!this.storage || !this.saver.pending()) return;
    const base = this.saver.base();
    const sent = this.saver.flush();
    if (base) keepUnsavedLayout(this.storage, { userId: this.userId, name: this.activeName, ...(this.layoutSet ? { set: this.layoutSet } : {}), page: this.writer, base: base.layout, revision: base.revision, edit: this.layout, sent, at: Date.now() });
  };

  /** Called when the shell itself unmounts — leaving the group, not changing page. */
  stop(): void {
    this.stopLayoutEvents?.();
    this.stopLayoutEvents = null;
    this.stopLayoutRecover?.();
    this.stopLayoutRecover = null;
    this.layoutRetry.cancel();
    this.stopNotes?.();
    this.stopNotes = null;
    this.stopInbox?.();
    this.stopInbox = null;
    this.feed.stop();
    if (browser) {
      window.removeEventListener("pageshow", this.wake);
      window.removeEventListener("pagehide", this.leave);
      document.removeEventListener("visibilitychange", this.wake);
    }
    this.saver.flush();
    this.saver.dispose();
    this.relay.dispose();
    this.transportLoss.dispose();
    this.feed.connection.dispose();
    this.files.transfers.dispose();
  }
}

const isOtherSet = (cause: unknown): boolean => cause instanceof ApiError && cause.code === "LAYOUT_SET_CHANGED";

const SHELL_KEY = Symbol("pdmux.shell");

/** Called once, by the `(shell)` layout. */
export function provideShellState(seed: ShellSeed): ShellState {
  const state = new ShellState(seed);
  setContext(SHELL_KEY, state);
  return state;
}

export function useShellState(): ShellState {
  const state = getContext<ShellState | undefined>(SHELL_KEY);
  if (!state) throw new Error("useShellState() outside the (shell) layout");
  return state;
}
