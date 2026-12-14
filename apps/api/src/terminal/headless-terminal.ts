import type { TerminalClientFrame } from "@pdmux/protocol";
import { parseTerminalServerFrame, SESSION_NAME_PATTERN, type TerminalServerFrame } from "@pdmux/protocol/terminal";

import { AppException } from "../common/app-exception";
import type { ScopedSession } from "../fleet/session-scope";
import { authorizeTerminal, type HostLookup } from "./terminal-auth";
import type { BrowserSocket, TerminalRelayService } from "./terminal-relay.service";

/** The size a new session starts at, and the one a session nobody watches is typed into at. */
export const HEADLESS_DEFAULT_SIZE = { cols: 80, rows: 24 } as const;

/**
 * The size a key press opens a watched session at: smaller than any real pane, so an engine
 * that sizes a screen to its largest viewer (one older than size owners) keeps the size the
 * person's pane gave it.
 */
export const HEADLESS_PEEK_SIZE = { cols: 20, rows: 5 } as const;

/** The one pane a headless connection opens. Its own connection namespaces it on the agent. */
const TERM_ID = "mcp";

/** How long an agent error after the last key still counts as this call's. */
const SETTLE_MS = 300;

type Relay = Pick<TerminalRelayService, "openConnection" | "handleClientFrame" | "closeConnection">;

export interface HeadlessTerminalDeps {
  relay: Relay;
  hosts: HostLookup;
  /** The fleet's per-socket buffer, as a person's terminal gets it. */
  bufferBytes: (scopeId: string) => Promise<number>;
  /** How long the agent has to answer an open (it gives its own attach 10 s). */
  timeoutMs?: number;
}

/** Who opens it: the token's person, in the token's scope. */
export interface HeadlessCaller {
  userId: string;
  userName: string | null;
  scopeId: string;
  /** The address of the MCP request that opened the session, for the audit rows; absent when unknown. */
  clientAddress?: string | null;
}

/**
 * A terminal with nobody at a screen: it opens a native session the way the dashboard does,
 * through the same relay, authorisation and audit, and closes it again.
 *
 * ⚠ NO AGENT CHANGE, AND NO SECOND PATH TO A PTY. Everything goes through
 * `TerminalRelayService` on an in-memory `BrowserSocket`, so a session this makes or types
 * into is one a person could have made or typed into from a pane — `terminal.open` and
 * `terminal.close` are audited as for any pane, and closing detaches the viewer while the
 * session stays.
 *
 * ⚠ TYPING HERE IS A PERSON'S TYPING, ON PURPOSE. The engine records it as input from a
 * viewer, so a lease on the session sees a person step in (LEASE_INTERVENED) and a workflow
 * step waiting on the session reads that a person carried on. That is what pressing a key in
 * a pane means, and a tool that pressed keys without it would be a way to type into a leased
 * session unseen.
 */
export class HeadlessTerminal {
  constructor(private readonly deps: HeadlessTerminalDeps) {}

  /**
   * Creates a named native session and leaves it running with nobody attached. It is created
   * by a passive viewer, so it has no size owner: the first person alone in it owns it at once.
   */
  async createSession(caller: HeadlessCaller, hostId: string, name: string): Promise<{ sessionId: string; name: string }> {
    if (!SESSION_NAME_PATTERN.test(name)) {
      throw new AppException("INVALID_SESSION_NAME", "A session name is 1-32 letters, digits, - or _", 400);
    }
    const pane = await this.open(caller, hostId);
    try {
      pane.send({ type: "open", termId: TERM_ID, target: { kind: "session", backend: "native", intent: "create", session: name, passive: true, ...HEADLESS_DEFAULT_SIZE } });
      const ready = await pane.until("ready", this.timeoutMs);
      if (!ready.sessionId) throw new AppException("NATIVE_SESSIONS_UNSUPPORTED", "The host did not open a native session", 409);
      return { sessionId: ready.sessionId, name };
    } finally {
      pane.close();
    }
  }

  /**
   * Types `inputs` into a native session, in order, and lets go of it.
   *
   * ⚠ THE SCREEN KEEPS ITS SIZE. The pane opens as a PASSIVE viewer: an agent and engine with
   * size owners never let it own the session or size it, whatever it types or resizes to.
   * An older agent or engine ignores that flag and sizes a session to the viewer that last
   * typed, which would shrink (or stretch) the screen everyone else sees and wrap its history
   * to that width. So, for those, the pane still opens small when somebody is watching (the
   * engine then keeps the size their pane gave it), reads that size from the first screen
   * (`canvasCols` × `canvasRows`) and resizes to exactly it BEFORE the first key. A session
   * nobody watches is typed into at 80 × 24, and the next person to type in it takes the size
   * back. Either way the pane reads the whole screen.
   *
   * @param watched whether the host reports the session attached somewhere. A stale answer
   *   costs one extra resize: a small screen only this pane drew is taken as nobody watching.
   */
  async pressKeys(
    caller: HeadlessCaller,
    hostId: string,
    sessionId: string,
    inputs: readonly string[],
    watched: boolean,
  ): Promise<{ cols: number; rows: number; sent: number }> {
    const pane = await this.open(caller, hostId);
    try {
      const opened = watched ? HEADLESS_PEEK_SIZE : HEADLESS_DEFAULT_SIZE;
      pane.send({ type: "open", termId: TERM_ID, target: { kind: "session", backend: "native", intent: "attach", sessionId, passive: true, ...opened } });
      await pane.until("ready", this.timeoutMs);
      const screen = await pane.until("screen", this.timeoutMs);
      const alone = screen.canvasCols === HEADLESS_PEEK_SIZE.cols && screen.canvasRows === HEADLESS_PEEK_SIZE.rows;
      const size = alone ? HEADLESS_DEFAULT_SIZE : { cols: screen.canvasCols, rows: screen.canvasRows };
      pane.send({ type: "resize", termId: TERM_ID, ...size });
      for (const data of inputs) pane.send({ type: "input", termId: TERM_ID, data });
      // An agent that refuses the input (a session that ended, a full queue) says so at once.
      await pane.settle(SETTLE_MS);
      return { ...size, sent: inputs.length };
    } finally {
      pane.close();
    }
  }

  private get timeoutMs(): number {
    return this.deps.timeoutMs ?? 15_000;
  }

  /** Authorised as a signed-in person opening a terminal on this host would be. */
  private async open(caller: HeadlessCaller, hostId: string): Promise<HeadlessPane> {
    const session: ScopedSession = {
      user: { id: caller.userId, name: caller.userName },
      session: { activeOrganizationId: caller.scopeId.startsWith("personal:") ? null : caller.scopeId },
    };
    const result = await authorizeTerminal({ session, hostId, hosts: this.deps.hosts });
    if (!result.ok) {
      if (result.status === 404) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      if (result.reason === "host disabled") throw new AppException("HOST_DISABLED", "This host is disabled", 409);
      throw new AppException("TERMINAL_REFUSED", `A terminal could not be opened: ${result.reason}`, result.status);
    }
    // A token's scope is fixed when it is minted; the session built from it must land there.
    if (result.principal.scopeId !== caller.scopeId) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    const pane = new HeadlessPane(this.deps.relay);
    pane.attach(this.deps.relay.openConnection({
      socket: pane.socket,
      hostId: result.host.id,
      hostLabel: result.host.label,
      principal: result.principal,
      bufferBytes: await this.deps.bufferBytes(result.principal.scopeId),
      clientAddress: caller.clientAddress ?? null,
    }));
    return pane;
  }
}

type FrameOf<T extends TerminalServerFrame["type"]> = Extract<TerminalServerFrame, { type: T }>;

/** One connection's frames, read in order by whoever waits on them. */
class HeadlessPane {
  private connectionId = "";
  private readonly frames: TerminalServerFrame[] = [];
  private closedBy: { code: number | undefined; reason: string | undefined } | null = null;
  private wake: (() => void) | null = null;

  readonly socket: BrowserSocket = {
    send: (data: string): void => {
      let raw: unknown;
      try {
        raw = JSON.parse(data);
      } catch {
        return;
      }
      const parsed = parseTerminalServerFrame(raw);
      if (!parsed.ok) return;
      this.frames.push(parsed.data);
      this.notify();
    },
    close: (code?: number, reason?: string): void => {
      this.closedBy = { code, reason };
      this.notify();
    },
    // Nothing queues toward a reader in this process, so the relay never drops a frame for it.
    bufferedAmount: 0,
  };

  constructor(private readonly relay: Relay) {}

  attach(connectionId: string): void {
    this.connectionId = connectionId;
  }

  send(frame: TerminalClientFrame): void {
    this.relay.handleClientFrame(this.connectionId, frame);
  }

  /** Detaches the viewer; the session stays. Safe to call twice. */
  close(): void {
    this.relay.closeConnection(this.connectionId, "closed");
  }

  /**
   * The next frame of this type. An error or exit before it, the relay closing the connection
   * (the agent is not connected) or the deadline passing is the call's answer instead.
   */
  async until<T extends "ready" | "screen">(type: T, timeoutMs: number): Promise<FrameOf<T>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = this.frames.shift();
      if (frame) {
        if (frame.type === type) return frame as FrameOf<T>;
        refuseFor(frame);
        continue;
      }
      if (this.closedBy) throw offline();
      const left = deadline - Date.now();
      if (left <= 0) throw new AppException("TERMINAL_TIMEOUT", "The host's agent did not answer in time", 504);
      await this.wait(left);
    }
  }

  /** Waits `ms` for a refusal; frames that are not one are read and dropped. */
  async settle(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      const frame = this.frames.shift();
      if (frame) {
        refuseFor(frame);
        continue;
      }
      if (this.closedBy) throw offline();
      const left = deadline - Date.now();
      if (left <= 0) return;
      await this.wait(left);
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private notify(): void {
    this.wake?.();
  }
}

function offline(): AppException {
  return new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
}

/** Throws for a frame that ends the call; returns for one that is only read past. */
function refuseFor(frame: TerminalServerFrame): void {
  if (frame.type === "exit") throw new AppException("SESSION_EXITED", "The session's program exited", 409);
  if (frame.type !== "error") return;
  // The agent and the session engine answer with a stable code (SESSION_EXISTS,
  // SESSION_NOT_FOUND, SESSION_LIMIT, NATIVE_SESSIONS_UNSUPPORTED …); passed through as one.
  const code = /^[A-Z][A-Z0-9_]{2,63}$/.test(frame.message) ? frame.message : "TERMINAL_REFUSED";
  const status = code === "SESSION_NOT_FOUND" ? 404 : code === "INVALID_SESSION_NAME" ? 400 : 409;
  throw new AppException(code, code === frame.message ? `The host refused: ${code}` : frame.message, status);
}
