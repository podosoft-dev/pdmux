/**
 * The live fleet: host rows now, metric trends over the window.
 *
 * TWO FEEDS, TWO CADENCES, ON PURPOSE. `GET /hosts` is one request that draws the
 * whole sidebar (rows + services + probe status). Scoped SSE invalidations request
 * a fresh snapshot; polling at the heartbeat interval recovers dropped events.
 * The metric series is per host and covers an hour, so it is
 * refreshed far more slowly — a sparkline whose pixels are 30s apart gains nothing
 * from being fetched every 5s, and re-reading it per host per poll would multiply
 * the load by the size of the fleet.
 *
 * A failed poll keeps the previous data on screen and records the error code. Blanking
 * the cards on one dropped request makes a working dashboard look broken.
 *
 * ⚠ KEEPING THE DATA IS NOT VOUCHING FOR IT. `now` used to advance only on a successful poll,
 * so an outage froze every card at its last moment — "last seen" stopped counting and the hosts
 * stayed green. `now` is the clock of the last attempt, and `connection` says whether the data
 * on screen is current; the shell draws it as unknown while it is not.
 */
import type { HostSeries, TerminalSlot } from "@pdmux/core";
import { errorCode, hostsApi, metricsApi } from "./api";
import { EndedSessions } from "./ended-sessions";
import { hostSeries, ownerOffline } from "./map";
import { ListedHosts, type HostsFrom } from "./listed-hosts";
import type { HostView } from "./types";
import { FleetEvents, type LayoutNotice } from "./fleet-events";
import { ServerConnection, isServerUnreachable } from "./server-connection.svelte";

/** Never poll faster than this, whatever the fleet's heartbeat is set to. */
const MIN_POLL_MS = 2000;
const HISTORY_REFRESH_MS = 60_000;

export interface FleetFeedOptions {
  initialHosts?: HostView[];
  heartbeatSec?: number;
  /** Trend window in seconds; the sparklines draw the same span. */
  windowSec?: number;
  /** Session-only screens do not request metric trends. */
  includeHistory?: boolean;
  /** Injectable for tests; one is created otherwise. */
  connection?: ServerConnection;
  /**
   * A second read that lands in the same tick as every host read (team sharing's shared sessions), so a
   * screen built from both never sees one without the other. It starts with the host read and resolves
   * to what applies it; it must not reject. Applied only when the host read succeeded.
   */
  alongside?: () => Promise<() => void>;
  /** What `initialHosts` belongs to. */
  initialFrom?: HostsFrom | null;
  /** The list read is of another organization than the layouts on screen were read in (`ListedHosts.organizationMoved`). */
  onOrganizationMoved?: () => void;
}

export class FleetFeed {
  hosts = $state<HostView[]>([]);
  /** What `hosts` belongs to, and which missing host is a deleted one. */
  readonly listed = new ListedHosts();
  history = $state<Record<string, HostSeries>>({});
  /** Epoch ms of the last poll, answered or not — the cards' "now". */
  now = $state<number>(Date.now());
  /** Epoch ms of the last successful poll: how old `hosts` is. */
  lastSuccessAt = $state<number>(Date.now());
  /** Error code of the last failed poll, cleared by the next success. */
  error = $state<string | null>(null);
  /** Whether the server can be reached; the hosts on screen are only current while it can. */
  readonly connection: ServerConnection;

  readonly windowSec: number;
  private readonly pollMs: number;
  private readonly includeHistory: boolean;
  private readonly alongside: (() => Promise<() => void>) | null;
  private readonly onOrganizationMoved: (() => void) | undefined;
  private hostTimer: ReturnType<typeof setInterval> | null = null;
  private historyTimer: ReturnType<typeof setInterval> | null = null;
  private historyBusy = false;
  private reading: Promise<void> | null = null;
  private rereading: Promise<void> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeReadAt = Number.NEGATIVE_INFINITY;
  private readonly ended = new EndedSessions();
  private readonly events: FleetEvents;
  private readonly workflowListeners = new Set<() => void>();
  private readonly noticeListeners = new Set<() => void>();
  private readonly claimListeners = new Set<() => void>();
  private readonly noteListeners = new Set<() => void>();
  private readonly conversationListeners = new Set<() => void>();
  private readonly chatSeenListeners = new Set<() => void>();
  private readonly credentialListeners = new Set<() => void>();
  /** Whether the stream stays open while the page is hidden; the notice presenter sets it. */
  keepStreamWhileHidden: () => boolean = () => false;
  private readonly layoutListeners = new Set<(notice: LayoutNotice | null) => void>();
  private stopRecover: (() => void) | null = null;

  constructor(options: FleetFeedOptions = {}) {
    this.connection = options.connection ?? new ServerConnection();
    this.events = new FleetEvents(() => this.noticed(), () => this.reload(), {
      connection: this.connection,
      workflows: () => {
        for (const listener of this.workflowListeners) listener();
      },
      notifications: () => {
        for (const listener of this.noticeListeners) listener();
      },
      claims: () => {
        for (const listener of this.claimListeners) listener();
      },
      notes: () => {
        for (const listener of this.noteListeners) listener();
      },
      conversations: () => {
        for (const listener of this.conversationListeners) listener();
      },
      chatSeen: () => {
        for (const listener of this.chatSeenListeners) listener();
      },
      credentials: () => {
        for (const listener of this.credentialListeners) listener();
      },
      keepWhileHidden: () => this.keepStreamWhileHidden(),
      layouts: (notice) => {
        for (const listener of this.layoutListeners) listener(notice);
      },
    });
    this.includeHistory = options.includeHistory !== false;
    this.alongside = options.alongside ?? null;
    this.hosts = options.initialHosts ?? [];
    this.onOrganizationMoved = options.onOrganizationMoved;
    this.listed.note(this.hosts, options.initialFrom ?? null);
    this.windowSec = options.windowSec ?? 3600;
    this.pollMs = Math.max(MIN_POLL_MS, (options.heartbeatSec ?? 5) * 1000);
  }

  /** Have every listener read again, as the stream's `ready` does: the data behind them was replaced. */
  announce(): void {
    for (const set of [this.workflowListeners, this.noticeListeners, this.claimListeners, this.noteListeners, this.conversationListeners, this.chatSeenListeners, this.credentialListeners]) {
      for (const listener of set) listener();
    }
  }

  /** True while the hosts on screen may no longer be what the server would say. */
  get stale(): boolean {
    return !this.connection.online;
  }

  /**
   * Hear `workflows.changed` on the stream this feed already holds, so a workflow screen
   * re-reads its runs when they move instead of polling or opening a second stream.
   * Returns the way to stop listening.
   */
  onWorkflowsChanged(listener: () => void): () => void {
    this.workflowListeners.add(listener);
    return () => {
      this.workflowListeners.delete(listener);
    };
  }

  /**
   * Hear `notifications.changed` (and the stream's `ready`/`resync`, after which a notice may
   * have been missed) on the stream this feed already holds. Returns the way to stop listening.
   */
  onNotificationsChanged(listener: () => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  /** Hear `claims.changed` (and `ready`/`resync`) on the same stream. Returns the way to stop listening. */
  onClaimsChanged(listener: () => void): () => void {
    this.claimListeners.add(listener);
    return () => {
      this.claimListeners.delete(listener);
    };
  }

  /** Hear `notes.changed` (and `ready`/`resync`) on the same stream. Returns the way to stop listening. */
  onNotesChanged(listener: () => void): () => void {
    this.noteListeners.add(listener);
    return () => {
      this.noteListeners.delete(listener);
    };
  }

  /** Hear `conversations.changed` (and `ready`/`resync`) on the same stream. Returns the way to stop listening. */
  onConversationsChanged(listener: () => void): () => void {
    this.conversationListeners.add(listener);
    return () => {
      this.conversationListeners.delete(listener);
    };
  }

  /** Hear `chat.seen` (and `ready`/`resync`): this person saw messages on another screen. Returns the way to stop listening. */
  onChatSeen(listener: () => void): () => void {
    this.chatSeenListeners.add(listener);
    return () => {
      this.chatSeenListeners.delete(listener);
    };
  }

  /** Hear `credentials.changed` (and `ready`/`resync`) on the same stream. Returns the way to stop listening. */
  onCredentialsChanged(listener: () => void): () => void {
    this.credentialListeners.add(listener);
    return () => {
      this.credentialListeners.delete(listener);
    };
  }

  /** Hear `layout.changed` on the same stream (see `FleetEventsOptions.layouts`). */
  onLayoutChanged(listener: (notice: LayoutNotice | null) => void): () => void {
    this.layoutListeners.add(listener);
    return () => {
      this.layoutListeners.delete(listener);
    };
  }

  start(): void {
    if (this.hostTimer) return;
    // Whatever changed while the server was away is read again — the hosts and the trends,
    // which would otherwise stay a minute behind on the history timer.
    this.stopRecover = this.connection.onRecover(() => void this.reload());
    void this.refresh();
    if (this.includeHistory) void this.refreshHistory();
    this.hostTimer = setInterval(() => void this.refresh(), this.pollMs);
    if (this.includeHistory) this.historyTimer = setInterval(() => void this.refreshHistory(), HISTORY_REFRESH_MS);
    this.events.start();
  }

  stop(): void {
    this.events.stop();
    this.stopRecover?.();
    this.stopRecover = null;
    if (this.hostTimer) clearInterval(this.hostTimer);
    if (this.historyTimer) clearInterval(this.historyTimer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.hostTimer = null;
    this.historyTimer = null;
    this.noticeTimer = null;
  }

  /** A session was ended from this screen: it leaves the list now, not at its host's next report. */
  sessionEnded(slot: TerminalSlot): void {
    this.hosts = this.ended.add(slot, this.hosts, Date.now());
  }

  /** Reads the hosts and then their trends again, as after a page load. */
  async reload(): Promise<void> {
    await this.refresh();
    await this.refreshHistory();
  }

  /**
   * Reads the hosts with a request that leaves AFTER this call.
   *
   * ⚠ NOT "join the read already on the wire". A poll or an SSE invalidation is often
   * mid-read, and that read may have left before the caller's own write landed. Joined,
   * it answered `removeHost` with the deleted host still in the fleet: nothing was pruned
   * and the saved layout kept a pane on a host that no longer exists. So a call during a
   * read waits for it and reads once more; every call made meanwhile shares that one
   * follow-up, which keeps the reads one at a time.
   */
  refresh(): Promise<void> {
    if (this.rereading) return this.rereading;
    if (!this.reading) return this.read();
    this.rereading = this.reading.then(() => {
      this.rereading = null;
      return this.read();
    });
    return this.rereading;
  }

  /**
   * The stream said that hosts changed: read them, at most once every `MIN_POLL_MS`.
   *
   * ⚠ EVERY HEARTBEAT OF EVERY HOST IS SUCH A NOTICE. Read one for one, a small fleet cost a screen
   * about two hundred requests a minute, two thirds of a person's budget; opening a few pages spent
   * the rest, and the refused stream and terminals looked like a lost server. The first notice reads
   * at once and the ones after it share a read at the end of the interval, so the last change is
   * always read. What a person did calls `refresh()` and never waits here.
   */
  private async noticed(): Promise<void> {
    if (this.noticeTimer) return;
    const wait = this.noticeReadAt + MIN_POLL_MS - Date.now();
    if (wait <= 0) return this.noticeRead();
    // Never longer than the interval, also when the clock was set back.
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      void this.noticeRead();
    }, Math.min(wait, MIN_POLL_MS));
  }

  private noticeRead(): Promise<void> {
    this.noticeReadAt = Date.now();
    return this.refresh();
  }

  private read(): Promise<void> {
    const reading = this.fetchHosts().finally(() => {
      if (this.reading === reading) this.reading = null;
    });
    this.reading = reading;
    return reading;
  }

  private async fetchHosts(): Promise<void> {
    const alongside = this.alongside?.() ?? null;
    try {
      let from: HostsFrom | null = null;
      const hosts = await hostsApi.list((named) => (from = named));
      const land = alongside ? await alongside : null;
      this.listed.note(hosts, from);
      this.hosts = this.ended.apply(hosts, Date.now());
      land?.();
      if (this.listed.organizationMoved()) this.onOrganizationMoved?.();
      this.lastSuccessAt = Date.now();
      this.error = null;
      this.connection.alive();
    } catch (cause: unknown) {
      this.error = errorCode(cause);
      if (isServerUnreachable(cause)) this.connection.lost();
      else this.connection.alive();
    } finally {
      this.now = Date.now();
    }
  }

  /**
   * Refresh every host's trend, one request at a time.
   *
   * Sequential rather than `Promise.all`: a fleet of thirty hosts would otherwise
   * open thirty connections at once, and nothing on screen needs them to land
   * together.
   */
  async refreshHistory(): Promise<void> {
    if (this.historyBusy) return;
    this.historyBusy = true;
    try {
      const next: Record<string, HostSeries> = { ...this.history };
      for (const host of this.hosts) {
        // Its owner is away: the request cannot succeed, and the history held stays.
        if (!host.enabled || ownerOffline(host)) continue;
        try {
          next[host.id] = hostSeries(await metricsApi.series(host.id, this.windowSec));
        } catch {
          // One host's history failing must not cost the others theirs.
        }
      }
      this.history = next;
    } finally {
      this.historyBusy = false;
    }
  }
}
