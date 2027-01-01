/**
 * The browser half of the terminal path.
 *
 * ONE SOCKET PER HOST, MANY PANES PER SOCKET. The server authorises a terminal
 * socket for exactly one host at upgrade time (`/terminal/ws?hostId=…`, session
 * cookie), because a terminal is remote command execution and that gate has to run
 * before any frame can be sent. Within a host, panes multiplex by `termId`, so
 * re-splitting a grid from 4-up to 9-up costs no handshakes, which is what a socket
 * per pane would have cost.
 *
 * ⚠ A `termId` IS OF ONE OPEN, NOT OF A SLOT. A terminal that was closed goes on talking for
 * a moment: its last output, its `exit`, a late `ready`. Under the slot's id those reached the
 * terminal opened there next: it ended, showed the other session's text, or wrote that
 * session's id into the layout. So every `open` frame has an id of its own (`nextTermId`).
 *
 * WHY IT LIVES IN THE APP: `@pdmux/ui` takes a `TerminalAdapter` precisely so that
 * transport stays here. The package must be installable by a project whose terminals
 * come from somewhere else entirely.
 *
 * RECONNECTION IS VISIBLE, NEVER SILENT. A socket that drops while a pane is on
 * screen leaves a terminal that looks alive and swallows every keystroke. Each pane
 * is told, in its own scrollback, that the relay went away and when it came back —
 * and because the default target is a multiplexer session, coming back reattaches to
 * work that kept running.
 */
import { isMouseUse, isTerminalUse } from "@pdmux/core";
import { SESSION_NAME_PATTERN, TERMINAL_WS_PATH, parseTerminalServerFrame } from "@pdmux/protocol/terminal";
import type { TerminalAccess, TerminalAdapter, TerminalConnection, TerminalOpenTarget, TerminalSize } from "@pdmux/ui";

/** What the page shows about the relay itself. */
/** `ended`: the person may no longer use the terminals, and nothing is retried. `closed`: the relay is gone with its page. */
export type RelayStatus = "idle" | "connecting" | "open" | "reconnecting" | "ended" | "closed";

/**
 * The subset of `WebSocket` this class uses.
 *
 * Handlers are properties rather than `addEventListener` so a test double is ten
 * lines instead of an event-target implementation.
 */
export interface RelaySocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

/** Notices written into a pane's scrollback. The app owns the wording (i18n). */
export interface RelayMessages {
  reconnecting: string;
  /** Written once per outage when the relay says the pane's host has no connected agent. */
  hostOffline: string;
  /** Written once when the person may no longer use this host's terminals and nothing is retried. */
  accessEnded: string;
  restored: string;
  dropped: (bytes: number) => string;
  failed: (message: string) => string;
  /** The saved session is gone and the host could not reopen it. */
  sessionMissing: string;
  /** The same, to a view pane: it cannot open a new session, so it is not told to. */
  sessionMissingViewer: string;
  /** A team share that let this pane open was taken back or lowered past it; the session goes on. */
  paneAccessEnded: string;
}

export interface TerminalRelayOptions {
  /** Base socket URL; the host id is appended as a query parameter per connection. */
  url?: string;
  createSocket?: (url: string) => RelaySocket;
  /**
   * A function when the wording can change while the relay lives — a locale switch must not
   * leave the next notice in the language the page loaded in.
   */
  messages?: Partial<RelayMessages> | (() => Partial<RelayMessages>);
  onStatus?: (status: RelayStatus) => void;
  /**
   * One host's status changed. The page shows it on that host's panes only — the
   * whole-screen `onStatus` is the worst host, which is the right banner and the
   * wrong pane label: a healthy host's pane must not say it is reconnecting.
   */
  onHostStatus?: (hostId: string, status: RelayStatus) => void;
  /** A program copied this text, in a pane that was used here within `CLIPBOARD_WINDOW_MS`. */
  onClipboard?: (text: string) => void;
  /** Backoff base/cap in ms. Exposed so a test does not wait seconds. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  random?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  /** Clock for the ping watchdog. */
  now?: () => number;
  /** How often an open socket is pinged; see `watch`. */
  pingIntervalMs?: number;
}

const DEFAULT_MESSAGES: RelayMessages = {
  reconnecting: "reconnecting to the relay",
  hostOffline: "the host is offline; retrying until its agent reconnects",
  accessEnded: "you can no longer use this terminal. Sign in again or ask an administrator for access, then reload the page",
  restored: "reconnected",
  dropped: (bytes) => `${bytes} bytes dropped`,
  failed: (message) => message,
  sessionMissing: "this session no longer exists on the host; open a new one with the same name above, or close this panel",
  sessionMissingViewer: "this session no longer exists on the host; it is shared with you to view, so it cannot be opened again here. Close this panel",
  paneAccessEnded: "your access to this session ended; the session itself keeps running",
};

const OPEN = 1;
/**
 * How long after input in a pane a program's copy there may reach this browser's clipboard. The host
 * already picks the one screen a person used within five seconds; this is the same question asked
 * here, with room for the round trip, so that no host can change the clipboard of an idle screen.
 * ⚠ A host can make a terminal send (a query it answers, reports of a passing pointer), so only
 * `isTerminalUse` counts as input.
 */
const CLIPBOARD_WINDOW_MS = 10_000;
/** The browser's liveness probe and the server's answer (`apps/api/src/pdmux/pdmux.ws.ts`). */
const PING_INTERVAL_MS = 10_000;
/** Silence after which a socket whose server answers pings is taken for dead. */
const PING_MISSES = 2.5;
/** The API relay's close code for a host without a connected agent (`terminal-relay.service.ts`). */
const HOST_OFFLINE_CLOSE = 4001;
/**
 * The API's close code for a terminal whose person may no longer use it: signed out, taken out of the
 * organization, or its organization gone (`apps/api/src/terminal/terminal-access.ts`).
 *
 * ⚠ ASKED ONCE MORE, THEN LEFT ALONE. Every other close is retried for as long as the pane is open,
 * and a refused upgrade looks like any failed one to a browser, so a person who lost access had a page
 * that asked again every eight seconds for good. The one question is for the person who still has
 * access with the login this browser holds NOW (a new password signs the old login out).
 */
const ACCESS_ENDED_CLOSE = 4403;
/** What a host answers when it has no native sessions, and what an agent answers before its server has welcomed it. */
const NATIVE_UNSUPPORTED = "NATIVE_SESSIONS_UNSUPPORTED";
/** How often a pane with a native session of its own asks again after that answer before it is taken as the last word. */
const NATIVE_ASKS = 5;
/** The API's answer to a pane that may open only once its host has reported (`apps/api/src/terminal/team-terminal.ts`). */
const VIEW_RECONNECT = "TERMINAL_VIEW_RECONNECT";
/**
 * The API's answer when the team share that let a pane open was taken back or lowered past it: the session goes on.
 * Also sent for each pane before the `ACCESS_ENDED_CLOSE` of a terminal that reaches nothing on its host any more,
 * so that close's sign-in advice, meant for a login that ended, reaches no pane.
 */
const PANE_ACCESS_ENDED = "TERMINAL_ACCESS_ENDED";

/** ANSI-dimmed, on its own lines, so a notice cannot be mistaken for program output. */
function notice(text: string): string {
  return `\r\n\u001b[2m[pdmux] ${text}\u001b[0m\r\n`;
}

/**
 * The toolbar's one word for the transport: the worst state among hosts that are expected to answer.
 *
 * ⚠ A HOST THAT IS NOT THERE IS NOT A TRANSPORT FAULT. A machine put to sleep, or an agent known
 * to be offline, keeps its socket retrying in the background — and with every host counted, one
 * sleeping machine held the toolbar red ("reconnecting to the terminal relay") for as long as it
 * slept. Its panes already say why they are dark; the banner is for hosts that should answer.
 */
export function bannerStatus(statuses: Readonly<Record<string, RelayStatus>>, reachable: ReadonlySet<string>): RelayStatus {
  const counted = Object.entries(statuses).filter(([hostId]) => reachable.has(hostId)).map(([, status]) => status);
  for (const status of ["reconnecting", "connecting", "open"] as const) {
    if (counted.includes(status)) return status;
  }
  return counted.includes("ended") ? "ended" : counted.includes("closed") ? "closed" : "idle";
}

/** Same-origin URL for the relay; the session cookie is what authenticates it. */
export function defaultRelayUrl(location: { protocol: string; host: string }): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${TERMINAL_WS_PATH}`;
}

interface NativeViewport { x: number; y: number; cols: number; rows: number; canvasCols: number; canvasRows: number; follow: boolean; alternate?: boolean; history?: number }
interface PaneEntry {
  backend?: "native" | "tmux";
  sessionId?: string;
  tmuxId?: string;
  intent?: "create" | "attach" | "ensure";
  sessionListeners: Set<(id: string) => void>;
  restoredListeners: Set<(restored: { reason: "reboot" }) => void>;
  /** Set when the host reopened this pane as a new shell after a restart. */
  restored?: { reason: "reboot" };
  missingListeners: Set<() => void>;
  /** Set when the host answered `SESSION_NOT_FOUND`; the pane offers a reopen by name. */
  missing?: boolean;
  /** The page shows this pane read only (`TerminalOpenTarget.readOnly`); only what is written into it depends on it. */
  readOnly?: boolean;
  accessListeners: Set<(access: TerminalAccess) => void>;
  /** What the server last said about this pane's access; read-only holds until the pane is opened again. */
  access?: TerminalAccess;
  viewListeners: Set<(viewport: NativeViewport) => void>;
  viewport?: NativeViewport;
  /**
   * The session's real size and whether this viewer owns it: the host's last `size` frame on this
   * socket. Absent means unknown (none yet, an older host, or the socket dropped since), which is
   * not the same as "another screen owns it".
   */
  size?: TerminalSize;
  sizeListeners: Set<(size: TerminalSize | null) => void>;
  /** The layout's slot this pane is in: one pane per slot, whatever host it is on. */
  slotId: string;
  /** What its frames are addressed by: new with every `open` frame (`sendOpen`), "" before the first. */
  termId: string;
  hostId: string;
  kind: "session" | "shell";
  session?: string;
  cols: number;
  rows: number;
  data: Set<(chunk: string) => void>;
  exit: Set<(code: number | null) => void>;
  /** Output that arrived before the pane subscribed — see COMPONENTS §3. */
  buffered: string;
  /** True once the relay has confirmed this pane at least once. */
  started: boolean;
  /** Confirmed on this socket, rather than merely attached before an outage. */
  attached: boolean;
  /** Told that its host is offline, and not attached since. */
  offline: boolean;
  /** Told that the person's access ended, and not attached since. */
  ended: boolean;
  /** How often in a row the host said it has no native sessions, while this pane holds one of its. */
  refused: number;
  /** How often in a row the server said to open this pane again after its host reports (`VIEW_RECONNECT`). */
  waits: number;
  /** Waiting to ask again after such an answer. The server has forgotten the pane, so nothing is sent for it meanwhile. */
  askHandle: unknown;
  /** Whether the host takes `mouse` frames for this pane, by its last `ready`. */
  mouse?: boolean;
  /** When a person last used this pane (`isTerminalUse`), by `now`. */
  usedAt: number | null;
  closed: boolean;
}

interface HostConnection {
  hostId: string;
  socket: RelaySocket | null;
  attempts: number;
  retryHandle: unknown;
  connectHandle: unknown;
  hadConnection: boolean;
  /** The relay's last close said the host has no agent; cleared once a pane attaches. */
  hostOffline: boolean;
  /**
   * `asked`: the server ended this person's access and one more connection is being tried.
   * `ended`: that one was refused as well; only the person coming back to the page tries again.
   */
  access: "held" | "asked" | "ended";
  /** By slot id. */
  panes: Map<string, PaneEntry>;
  /** Last status reported through `onHostStatus`. */
  status: RelayStatus;
  /** Whether the fleet last said this host is reachable — see `noteReachable`. */
  reachable: boolean | null;
  /** Ping watchdog: its timer, the last frame of any kind, and whether this socket's server answers pings. */
  pingHandle: unknown;
  lastInboundAt: number;
  /** When the oldest ping that nothing has come back for was sent; null when none is waiting. */
  unansweredSince: number | null;
  pongSeen: boolean;
}

export class TerminalRelay implements TerminalAdapter {
  private readonly url: string;
  private readonly createSocket: (url: string) => RelaySocket;
  private readonly wording: () => Partial<RelayMessages>;
  private readonly onStatus: (status: RelayStatus) => void;
  private readonly onHostStatus: (hostId: string, status: RelayStatus) => void;
  private readonly onClipboard: ((text: string) => void) | undefined;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly random: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private readonly now: () => number;
  private readonly pingIntervalMs: number;

  private readonly connections = new Map<string, HostConnection>();
  private disposed = false;
  /** How many `open` frames were made. */
  private opens = 0;

  status: RelayStatus = "idle";

  constructor(options: TerminalRelayOptions = {}) {
    this.url = options.url ?? "";
    this.createSocket =
      options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as RelaySocket);
    const messages = options.messages;
    this.wording = typeof messages === "function" ? messages : () => messages ?? {};
    this.onStatus = options.onStatus ?? ((): void => {});
    this.onHostStatus = options.onHostStatus ?? ((): void => {});
    this.onClipboard = options.onClipboard;
    this.retryBaseMs = options.retryBaseMs ?? 500;
    this.retryMaxMs = options.retryMaxMs ?? 8000;
    this.random = options.random ?? Math.random;
    this.schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancel = options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = options.now ?? Date.now;
    this.pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
  }

  /** Read at each notice, so the wording follows the page's current locale. */
  private get messages(): RelayMessages {
    return { ...DEFAULT_MESSAGES, ...this.wording() };
  }

  /** How many panes currently hold a connection. Used by the page's status line. */
  get paneCount(): number {
    let total = 0;
    for (const connection of this.connections.values()) total += connection.panes.size;
    return total;
  }

  /** The URL for one host's socket. The host id is authorised at upgrade time. */
  socketUrl(hostId: string): string {
    const separator = this.url.includes("?") ? "&" : "?";
    return `${this.url}${separator}hostId=${encodeURIComponent(hostId)}`;
  }

  open(target: TerminalOpenTarget): TerminalConnection {
    // A slot that is re-targeted keeps its id — possibly onto another host — so the
    // old pane is released wherever it lives before the new one is registered.
    this.releaseSlot(target.slotId);

    const connection = this.connectionFor(target.hostId);
    const entry: PaneEntry = {
      slotId: target.slotId,
      termId: "",
      hostId: target.hostId,
      kind: target.kind,
      ...(target.backend ? { backend: target.backend } : {}),
      ...(target.tmuxId ? { tmuxId: target.tmuxId } : {}),
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.intent ? { intent: target.intent } : {}),
      ...(target.readOnly ? { readOnly: true } : {}),
      sessionListeners: new Set(), viewListeners: new Set(), restoredListeners: new Set(), missingListeners: new Set(), accessListeners: new Set(), sizeListeners: new Set(),
      ...(target.session ? { session: target.session } : {}),
      cols: target.cols,
      rows: target.rows,
      data: new Set(),
      exit: new Set(),
      buffered: "",
      started: false,
      attached: false,
      offline: false,
      ended: false,
      refused: 0,
      waits: 0,
      askHandle: null,
      usedAt: null,
      closed: false,
    };
    connection.panes.set(entry.slotId, entry);
    this.ensureSocket(connection);
    this.sendOpen(connection, entry);

    return {
      resolveTmuxSession: (id: string, name?: string): void => {
        if (!/^\$[0-9]{1,16}$/.test(id) || entry.backend === "native") return;
        // A new name is only taken for the session this pane already holds: the layout
        // moved it there because pdmux renamed that session (`resolveSessionSlot`), and a
        // reconnect with the old name would no longer match it on the host.
        if (name && SESSION_NAME_PATTERN.test(name) && (!entry.tmuxId || entry.tmuxId === id)) entry.session = name;
        entry.tmuxId = id;
        entry.backend = "tmux";
      },
      scrollHistory: (delta: number): void => { this.sendFor(connection, entry, { type: "viewport", x: 0, y: 0, follow: false, history: delta }); },
      viewport: (x: number, y: number, follow = false): void => { this.sendFor(connection, entry, { type: "viewport", x, y, follow }); },
      onViewport: (listener: (viewport: NativeViewport) => void): (() => void) => { entry.viewListeners.add(listener); if (entry.viewport) listener(entry.viewport); return () => entry.viewListeners.delete(listener); },
      onSession: (listener: (id: string) => void): (() => void) => { entry.sessionListeners.add(listener); if (entry.sessionId) listener(entry.sessionId); return () => entry.sessionListeners.delete(listener); },
      onRestored: (listener: (restored: { reason: "reboot" }) => void): (() => void) => { entry.restoredListeners.add(listener); if (entry.restored) listener(entry.restored); return () => entry.restoredListeners.delete(listener); },
      onMissing: (listener: () => void): (() => void) => { entry.missingListeners.add(listener); if (entry.missing) listener(); return () => entry.missingListeners.delete(listener); },
      onAccess: (listener: (access: TerminalAccess) => void): (() => void) => { entry.accessListeners.add(listener); if (entry.access) listener(entry.access); return () => entry.accessListeners.delete(listener); },
      send: (data: string, source?: "wheel"): void => {
        if (entry.closed) return;
        if (isTerminalUse(data, source)) entry.usedAt = this.now();
        this.sendFor(connection, entry, { type: "input", data, ...(source ? { source } : {}) });
      },
      // `attached` is this pane's own, so another pane that never attaches does not answer for it.
      canSend: (): boolean => !entry.closed && entry.attached && connection.socket?.readyState === OPEN,
      // ⚠ ONLY A HOST THAT SAID SO IS SENT ONE. An older one is not sent the same report as text
      // either: from column 96 on its program would read other characters. The click is dropped.
      mouse: (report): void => {
        if (entry.closed || !entry.mouse) return;
        if (isMouseUse(report.button)) entry.usedAt = this.now();
        this.sendFor(connection, entry, { type: "mouse", ...report });
      },
      // This viewer's box. It sizes the session only when this viewer owns the size (the host
      // decides: typing makes a viewer the owner). An unchanged box sends nothing.
      //
      // ⚠ NOTHING HERE RESENDS THE SIZE TO "CLAIM" THE SESSION. A resend on focus, on a window
      // coming back or on a reattach used to be how a pane took a native screen back; with one
      // size owner per session that would move the size every time a screen was looked at.
      // Taking the size is a person's act: typing, or `take`.
      resize: (cols: number, rows: number): void => {
        if (entry.closed || (cols === entry.cols && rows === entry.rows)) return;
        entry.cols = cols;
        entry.rows = rows;
        this.sendFor(connection, entry, { type: "resize", cols, rows });
      },
      // "Fit to this screen": the current box, sent even when it has not changed.
      take: (): void => {
        if (entry.closed) return;
        this.sendFor(connection, entry, { type: "resize", cols: entry.cols, rows: entry.rows, take: true });
      },
      onSize: (listener: (size: TerminalSize | null) => void): (() => void) => {
        entry.sizeListeners.add(listener);
        listener(entry.size ?? null);
        return () => entry.sizeListeners.delete(listener);
      },
      onData: (listener: (data: string) => void): (() => void) => {
        entry.data.add(listener);
        if (entry.buffered) {
          const pending = entry.buffered;
          entry.buffered = "";
          listener(pending);
        }
        return () => entry.data.delete(listener);
      },
      onExit: (listener: (code: number | null) => void): (() => void) => {
        entry.exit.add(listener);
        return () => entry.exit.delete(listener);
      },
      close: (): void => {
        if (entry.closed) return;
        entry.closed = true;
        this.sendFor(connection, entry, { type: "close" });
        this.stopAsking(entry);
        connection.panes.delete(entry.slotId);
        this.refreshStatus();
        // The socket stays: opening another terminal on this host is the most likely
        // next action, and a live socket makes it instant.
      },
    };
  }

  /**
   * The tab is in front of somebody again — stop waiting out the backoff.
   *
   * ⚠ THE BACKOFF IS RIGHT FOR A SERVER THAT IS DOWN AND WRONG FOR A PHONE THAT WAS ASLEEP.
   * The delay doubles to eight seconds and the timer itself is frozen while the tab is
   * suspended, so a socket that died during the night is reconnected at some point after the
   * screen comes back — and until it does, the pane shows the last frame it ever received,
   * which is indistinguishable from a session that stopped. That is the exact moment this
   * dashboard is used for: give an agent an instruction, put the phone away, come back later
   * and read what happened.
   *
   * Reconnecting is safe to ask for at any time: the default target is a multiplexer session,
   * `onopen` reattaches every live pane, and a connection that is already open or connecting is
   * left alone. Resetting `attempts` matters too — an hours-old failure count would otherwise
   * make the FIRST retry after waking the longest one.
   */
  wake(): void {
    if (this.disposed) return;
    for (const connection of this.connections.values()) this.wakeConnection(connection);
    this.refreshStatus();
  }

  /**
   * The fleet's view of which hosts are reachable, from every poll.
   *
   * ⚠ A HOST THAT COMES BACK SHOULD NOT WAIT OUT A BACKOFF THAT GREW WHILE IT WAS AWAY. A host
   * that was asleep, powered off or rebooting has had its socket refused for minutes, so the
   * retry delay has reached its cap — and the panes would keep showing "reconnecting" for up to
   * that long after the card already says the host is online. The transition is the signal:
   * only a host that was unreachable and now is reachable is dialled at once, so a poll that
   * merely repeats what it said before costs nothing.
   */
  noteReachable(hostIds: Iterable<string>): void {
    if (this.disposed) return;
    const reachable = new Set(hostIds);
    let woke = false;
    for (const connection of this.connections.values()) {
      const now = reachable.has(connection.hostId);
      if (now && connection.reachable === false) {
        this.wakeConnection(connection);
        this.askWaitingNow(connection);
        woke = true;
      }
      connection.reachable = now;
    }
    if (woke) this.refreshStatus();
  }

  /** This host's status, as its panes should show it. */
  statusOf(hostId: string): RelayStatus {
    if (this.disposed) return "closed";
    const connection = this.connections.get(hostId);
    return connection ? this.connectionStatus(connection) : "idle";
  }

  private wakeConnection(connection: HostConnection): void {
    if (connection.socket) return;
    if (connection.retryHandle !== null) {
      this.cancel(connection.retryHandle);
      connection.retryHandle = null;
    }
    connection.attempts = 0;
    this.ensureSocket(connection);
  }

  /** Close every socket for good — call it when the page unmounts. */
  dispose(): void {
    this.disposed = true;
    for (const connection of this.connections.values()) {
      if (connection.retryHandle !== null) this.cancel(connection.retryHandle);
      connection.retryHandle = null;
      for (const pane of connection.panes.values()) { pane.closed = true; this.stopAsking(pane); }
      connection.panes.clear();
      this.closeSocket(connection);
      if (connection.status !== "closed") {
        connection.status = "closed";
        this.onHostStatus(connection.hostId, "closed");
      }
    }
    this.connections.clear();
    this.setStatus("closed");
  }

  private connectionFor(hostId: string): HostConnection {
    const existing = this.connections.get(hostId);
    if (existing) return existing;
    const created: HostConnection = {
      hostId,
      socket: null,
      attempts: 0,
      retryHandle: null,
      connectHandle: null,
      hadConnection: false,
      hostOffline: false,
      access: "held",
      panes: new Map(),
      status: "idle",
      reachable: null,
      pingHandle: null,
      lastInboundAt: 0,
      unansweredSince: null,
      pongSeen: false,
    };
    this.connections.set(hostId, created);
    return created;
  }

  private releaseSlot(slotId: string): void {
    for (const connection of this.connections.values()) {
      const pane = connection.panes.get(slotId);
      if (!pane) continue;
      // The next terminal of this slot has another id, so nothing else would end this one on its host.
      if (connection.socket?.readyState === OPEN) this.sendFor(connection, pane, { type: "close" });
      this.release(connection, pane, null);
    }
  }

  /**
   * The id of the next `open` frame, never used before by this relay. The server takes 1 to 32 of
   * `[A-Za-z0-9_-]` and puts the browser's connection in front of it, so other tabs need no care here. The
   * slot is in it for whoever reads a log or an audit row; only the number makes it another one.
   */
  private nextTermId(slotId: string): string {
    this.opens += 1;
    return `${slotId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 16)}-${this.opens}`;
  }

  private closeSocket(connection: HostConnection): void {
    if (connection.connectHandle !== null) this.cancel(connection.connectHandle);
    connection.connectHandle = null;
    if (connection.pingHandle !== null) this.cancel(connection.pingHandle);
    connection.pingHandle = null;
    const socket = connection.socket;
    connection.socket = null;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // A socket that is already gone needs no closing.
    }
  }

  private setStatus(status: RelayStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status);
  }

  /**
   * One status for a screen that may hold several hosts.
   *
   * A single host that is retrying is what the user needs to know about, so the
   * worst state wins: a green banner while one column silently eats keystrokes is
   * exactly the failure this reports.
   */
  private refreshStatus(): void {
    if (this.disposed) return this.setStatus("closed");
    let anyReconnecting = false;
    let anyOpen = false;
    let anyConnecting = false;
    let anyEnded = false;
    for (const connection of this.connections.values()) {
      const status = this.connectionStatus(connection);
      if (status !== connection.status) {
        connection.status = status;
        this.onHostStatus(connection.hostId, status);
      }
      if (status === "reconnecting") anyReconnecting = true;
      else if (status === "connecting") anyConnecting = true;
      else if (status === "open") anyOpen = true;
      else if (status === "ended") anyEnded = true;
    }
    if (anyReconnecting) return this.setStatus("reconnecting");
    if (anyConnecting) return this.setStatus("connecting");
    this.setStatus(anyOpen ? "open" : anyEnded ? "ended" : "idle");
  }

  /** One host's state: the same rules as the whole screen, without the other hosts. */
  private connectionStatus(connection: HostConnection): RelayStatus {
    if (connection.panes.size === 0) return "idle";
    // An offline host is not a transport fault: its panes say so themselves, and counting it
    // would mark every healthy pane on the screen as reconnecting — in the toolbar's total and
    // in the per-host banner alike, which is why the rule lives here and not in the total.
    if (connection.hostOffline) return "idle";
    if (connection.access === "ended") return "ended";
    if (connection.retryHandle !== null || (connection.hadConnection && !connection.socket)) return "reconnecting";
    if ([...connection.panes.values()].some((pane) => pane.refused > 0 || pane.waits > 0)) return "reconnecting";
    if (connection.socket?.readyState === OPEN && [...connection.panes.values()].every((pane) => pane.attached)) return "open";
    if (connection.attempts > 0) return "reconnecting";
    return connection.socket ? "connecting" : "idle";
  }

  private ensureSocket(connection: HostConnection): void {
    if (this.disposed || connection.socket || connection.retryHandle !== null || connection.panes.size === 0) return;
    let socket: RelaySocket;
    try { socket = this.createSocket(this.socketUrl(connection.hostId)); }
    catch { this.retry(connection); this.refreshStatus(); return; }
    connection.socket = socket;
    connection.connectHandle = this.schedule(() => {
      if (connection.socket === socket && socket.readyState !== OPEN) this.dropped(connection);
    }, 15_000);
    this.refreshStatus();
    socket.onopen = (): void => {
      if (connection.connectHandle !== null) this.cancel(connection.connectHandle);
      connection.connectHandle = null;
      connection.hadConnection = true;
      connection.access = "held";
      this.watch(connection, socket);
      // Re-open every live pane. The default target is a multiplexer session, so
      // this reattaches to work that kept running while the socket was away.
      for (const pane of connection.panes.values()) {
        this.sendOpen(connection, pane);
      }
      this.refreshStatus();
    };
    socket.onmessage = (event: { data: unknown }): void => this.receive(connection, event.data);
    socket.onclose = (event: { code: number }): void => this.dropped(connection, event.code);
    socket.onerror = (): void => this.dropped(connection);
  }

  private dropped(connection: HostConnection, code?: number): void {
    if (this.disposed || !connection.socket) return;
    this.closeSocket(connection);
    // An offline host is not a relay outage, and a pane that never attached would
    // otherwise stay blank while it retries. Say so once per outage, not per retry.
    const hostOffline = code === HOST_OFFLINE_CLOSE;
    connection.hostOffline = hostOffline;
    if (code === ACCESS_ENDED_CLOSE) { connection.access = "asked"; connection.attempts = 0; }
    else if (connection.access === "asked") connection.access = "ended";
    const ended = connection.access === "ended";
    for (const pane of connection.panes.values()) {
      if (hostOffline) {
        if (!pane.offline) this.emit(pane, notice(this.messages.hostOffline));
        pane.offline = true;
      } else if (ended) {
        if (!pane.ended) this.emit(pane, notice(this.messages.accessEnded));
        pane.ended = true;
      } else if (pane.attached) this.emit(pane, notice(this.messages.reconnecting));
      pane.attached = false;
      // The next socket opens every pane.
      this.stopAsking(pane);
      // What the host said about the size was true of that socket; the next one says again.
      this.setSize(pane, undefined);
    }
    if (connection.panes.size > 0 && !ended) this.retry(connection);
    this.refreshStatus();
  }

  private retry(connection: HostConnection): void {
    if (this.disposed || connection.retryHandle !== null) return;
    const delay = this.backoff(connection.attempts);
    connection.attempts += 1;
    connection.retryHandle = this.schedule(() => {
      connection.retryHandle = null;
      this.ensureSocket(connection);
    }, delay);
  }

  private backoff(attempts: number): number {
    // Jitter matters with many tabs open: without it every dashboard in the office
    // retries in the same millisecond after a server restart.
    const base = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** attempts);
    return Math.round(base * (0.7 + this.random() * 0.6));
  }

  /**
   * Asks again for a native session the host says it knows nothing of. Returns false when that answer is the last word.
   *
   * ⚠ A HOST THAT GAVE THIS PANE A SESSION HAS NATIVE SESSIONS. Its agent gives the same answer for a moment after it
   * has restarted, and a pane that took it as final stayed dead until the page was loaded again, with its session
   * running. A pane without a session of its own has no such evidence, and an agent that was replaced by one without
   * native sessions answers the same each time: both are told why.
   */
  private askAgain(connection: HostConnection, pane: PaneEntry): boolean {
    if (pane.backend !== "native" || !pane.sessionId || pane.refused >= NATIVE_ASKS) return false;
    this.askLater(connection, pane, pane.refused);
    pane.refused += 1;
    this.refreshStatus();
    return true;
  }

  /**
   * Opens the pane again once its host has reported (`VIEW_RECONNECT`), with no one asked to press anything.
   * Without a count: the host may be away for long, and each ask is one frame the server answers at once.
   * The backoff is capped (`retryMaxMs`), and the host coming back asks at once (`noteReachable`).
   */
  private waitForReport(connection: HostConnection, pane: PaneEntry): void {
    this.askLater(connection, pane, pane.waits);
    pane.waits += 1;
    this.refreshStatus();
  }

  private askLater(connection: HostConnection, pane: PaneEntry, attempt: number): void {
    if (pane.attached) this.emit(pane, notice(this.messages.reconnecting));
    pane.attached = false;
    this.setSize(pane, undefined);
    pane.askHandle = this.schedule(() => {
      pane.askHandle = null;
      this.sendOpen(connection, pane);
    }, this.backoff(attempt));
  }

  /** The host is reachable again: a pane waiting for its report asks now rather than after its backoff. */
  private askWaitingNow(connection: HostConnection): void {
    for (const pane of connection.panes.values()) {
      if (pane.waits === 0 || pane.askHandle === null) continue;
      this.stopAsking(pane);
      this.sendOpen(connection, pane);
    }
  }

  private stopAsking(pane: PaneEntry): void {
    if (pane.askHandle !== null) this.cancel(pane.askHandle);
    pane.askHandle = null;
  }

  private sendOpen(connection: HostConnection, pane: PaneEntry): void {
    // Another agent, engine or server may answer this time.
    pane.mouse = false;
    pane.termId = this.nextTermId(pane.slotId);
    this.send(connection, {
      type: "open",
      termId: pane.termId,
      target: {
        kind: pane.kind,
        // The name travels with a tmux id: the host checks the pair, and reopens the
        // session by name when the restart took the tmux server away.
        ...(pane.tmuxId && pane.backend !== "native" ? { tmuxId: pane.tmuxId } : {}),
        ...(pane.session ? { session: pane.session } : {}),
        ...(pane.backend ? { backend: pane.backend } : {}),
        ...(pane.sessionId ? { sessionId: pane.sessionId } : {}),
        ...(pane.intent ? { intent: pane.intent } : {}),
        cols: pane.cols,
        rows: pane.rows,
      },
    });
  }

  /** A frame for an open pane. ⚠ Not for one that waits to ask again: the server ends a pane it does not know. */
  private sendFor(connection: HostConnection, pane: PaneEntry, frame: Record<string, unknown>): void {
    if (pane.askHandle === null) this.send(connection, { ...frame, termId: pane.termId });
  }

  private send(connection: HostConnection, frame: Record<string, unknown>): void {
    const socket = connection.socket;
    if (!socket || socket.readyState !== OPEN) {
      // Input typed while the relay is away is genuinely lost — the pane has already
      // said so in its scrollback, which is more honest than replaying keystrokes
      // into a shell that may have moved on.
      if (connection.access !== "ended") this.ensureSocket(connection);
      return;
    }
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      this.dropped(connection);
    }
  }

  private receive(connection: HostConnection, raw: unknown): void {
    connection.lastInboundAt = this.now();
    connection.unansweredSince = null;
    let payload: unknown;
    try {
      payload = JSON.parse(String(raw));
    } catch {
      return; // A frame we cannot read costs that frame, never the socket.
    }
    if (isPong(payload)) {
      connection.pongSeen = true;
      return;
    }
    const parsed = parseTerminalServerFrame(payload);
    if (!parsed.ok) return;
    const frame = parsed.data;
    const pane = [...connection.panes.values()].find(({ termId }) => termId === frame.termId);
    // Until it is asked for again, only answers to what was sent before the refusal come: "unknown terminal" to a key.
    if (!pane || pane.askHandle !== null) return;

    switch (frame.type) {
      case "ready":
        pane.mouse = frame.mouse === true;
        if (frame.tmuxId) { pane.tmuxId = frame.tmuxId; pane.backend = "tmux"; }
        if (frame.backend === "native" && frame.sessionId) {
          // Also the answer for a saved tmux pane the host reopened as native: every
          // later open must target this UUID, not the tmux id it was saved with.
          pane.backend = "native"; pane.sessionId = frame.sessionId; pane.intent = "attach";
          delete pane.tmuxId;
          for (const listener of pane.sessionListeners) listener(frame.sessionId);
        }
        if (frame.restored) {
          pane.restored = frame.restored;
          for (const listener of pane.restoredListeners) listener(frame.restored);
        }
        this.attached(connection, pane);
        break;
      case "screen":
        this.attached(connection, pane);
        pane.viewport = { x: frame.x, y: frame.y, cols: frame.cols, rows: frame.rows, canvasCols: frame.canvasCols, canvasRows: frame.canvasRows, follow: frame.follow, alternate: frame.alternate, history: frame.history };
        for (const listener of pane.viewListeners) listener(pane.viewport);
        this.emit(pane, frame.data);
        break;
      case "session-result": break;
      case "access":
        // Never wider: an open pane that went down stays read-only until it is opened again.
        if (frame.readOnly) this.tellAccess(pane, "read-only");
        break;
      case "size":
        this.setSize(pane, { cols: frame.cols, rows: frame.rows, owner: frame.owner });
        break;
      case "clipboard":
        if (pane.usedAt !== null && this.now() - pane.usedAt <= CLIPBOARD_WINDOW_MS) this.onClipboard?.(frame.text);
        break;
      case "output":
        this.attached(connection, pane);
        if (frame.dropped > 0) this.emit(pane, notice(this.messages.dropped(frame.dropped)));
        this.emit(pane, frame.data);
        break;
      case "exit":
        this.release(connection, pane, frame.code);
        break;
      case "error":
        if (frame.message === NATIVE_UNSUPPORTED && this.askAgain(connection, pane)) break;
        if (frame.message === VIEW_RECONNECT) { this.waitForReport(connection, pane); break; }
        // Access ended, not the session: nothing here says the session or its programs are gone.
        if (frame.message === PANE_ACCESS_ENDED) {
          this.emit(pane, notice(this.messages.paneAccessEnded));
          this.tellAccess(pane, "ended");
          this.release(connection, pane, null);
          break;
        }
        // A saved session the host no longer has (and could not reopen — no restart, or
        // an agent too old to restore) is the one refusal a person can act on: say what
        // to do instead of the bare code.
        // A view pane (opened read only, or lowered to it since) cannot open a new session: it is not told to.
        const viewer = pane.readOnly === true || pane.access === "read-only";
        this.emit(pane, notice(frame.message === "SESSION_NOT_FOUND" ? (viewer ? this.messages.sessionMissingViewer : this.messages.sessionMissing) : this.messages.failed(frame.message)));
        // The pane offers to open a new session under the saved name. It does not reopen by
        // itself: the programs that ran there are gone, and a fresh shell that appears on its
        // own would read as the old session.
        if (frame.message === "SESSION_NOT_FOUND") {
          pane.missing = true;
          for (const listener of pane.missingListeners) listener();
        }
        this.release(connection, pane, null);
        break;
    }
  }

  private attached(connection: HostConnection, pane: PaneEntry): void {
    // A successful upgrade is not a restored terminal: the agent may still be
    // offline. Reset backoff and announce recovery only after terminal frames arrive.
    if ((pane.started || pane.offline || pane.ended) && !pane.attached) this.emit(pane, notice(this.messages.restored));
    pane.started = true;
    pane.attached = true;
    pane.offline = false;
    pane.ended = false;
    pane.refused = 0;
    pane.waits = 0;
    connection.attempts = 0;
    connection.hostOffline = false;
    this.refreshStatus();
  }

  private tellAccess(pane: PaneEntry, access: TerminalAccess): void {
    if (pane.access === access || pane.access === "ended") return;
    pane.access = access;
    for (const listener of pane.accessListeners) listener(access);
  }

  private setSize(pane: PaneEntry, size: TerminalSize | undefined): void {
    const before = pane.size;
    if (before === size || (before && size && before.cols === size.cols && before.rows === size.rows && before.owner === size.owner)) return;
    if (size) pane.size = size;
    else delete pane.size;
    for (const listener of pane.sizeListeners) listener(size ?? null);
  }

  private emit(pane: PaneEntry, chunk: string): void {
    if (!pane.data.size) {
      pane.buffered += chunk;
      return;
    }
    for (const listener of pane.data) listener(chunk);
  }

  private release(connection: HostConnection, pane: PaneEntry, code: number | null): void {
    pane.closed = true;
    this.stopAsking(pane);
    connection.panes.delete(pane.slotId);
    for (const listener of pane.exit) listener(code);
    pane.data.clear();
    pane.exit.clear();
    this.refreshStatus();
  }

  /**
   * Ping an open socket and drop it when its server has gone quiet.
   *
   * ⚠ A HALF-OPEN SOCKET NEVER CLOSES ON ITS OWN. A proxy that went away without a FIN, or a
   * laptop that changed networks, leaves `readyState` at OPEN while nothing arrives and every
   * keystroke disappears — the server pings the browser at the protocol level, but a browser
   * cannot see or answer that from script. So the page asks: an application `ping` every
   * interval, which the server answers with `pong`.
   *
   * ⚠ ONLY A SERVER THAT HAS ANSWERED ONE IS HELD TO IT. An older server ignores the ping, and
   * dropping its socket for silence would reconnect a healthy terminal every half minute. Any
   * frame counts as life, so a busy pane is never dropped for a late pong.
   *
   * ⚠ SILENCE ALONE IS NOT PROOF: SOMETHING MUST HAVE BEEN ASKED AND NOT ANSWERED. A browser runs
   * the timers of a hidden tab once a minute, so the last pong is always a minute old when the
   * tick comes, however fast the server answered. Judged by its age alone, every quiet terminal
   * in a hidden tab was dropped after two minutes, dialled again a minute later, and so on.
   */
  private watch(connection: HostConnection, socket: RelaySocket): void {
    connection.lastInboundAt = this.now();
    connection.pongSeen = false;
    connection.unansweredSince = null;
    const tick = (): void => {
      connection.pingHandle = null;
      if (connection.socket !== socket || socket.readyState !== OPEN) return;
      const now = this.now();
      const silent = now - connection.lastInboundAt > this.pingIntervalMs * PING_MISSES;
      const waiting = connection.unansweredSince !== null && now - connection.unansweredSince >= this.pingIntervalMs;
      if (connection.pongSeen && silent && waiting) {
        this.dropped(connection);
        return;
      }
      connection.unansweredSince ??= now;
      try { socket.send(JSON.stringify({ type: "ping", termId: "", ts: now })); } catch { this.dropped(connection); return; }
      connection.pingHandle = this.schedule(tick, this.pingIntervalMs);
    };
    if (connection.pingHandle !== null) this.cancel(connection.pingHandle);
    connection.pingHandle = this.schedule(tick, this.pingIntervalMs);
  }
}

function isPong(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { type?: unknown }).type === "pong";
}
