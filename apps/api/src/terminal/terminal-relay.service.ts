import { ProductLogger } from "../logging/product-logger";
import { randomBytes } from "node:crypto";
import {
  safeParse,
  terminalClientFrameSchema,
  type MuxSession,
  type TerminalClientFrame,
  type TerminalServerFrame,
} from "@pdmux/protocol";
import type { TerminalAccessFrame } from "@pdmux/protocol/terminal";
import { recordAudit } from "../common/audit-text";
import { AgentRegistryService } from "../agents/agent-registry.service";
import { withSessionId } from "./session-id";
import type { TerminalPrincipal } from "./terminal-auth";
import { knowsPassive, PANE_ACCESS_ENDED, VIEW_NEEDS_NEWER_AGENT, VIEW_RECONNECT, type PaneGrant } from "./team-terminal";

/** What the relay needs from a browser socket. Structural so the whole relay is
 *  testable without a network (and so a future transport can plug in). */
export interface BrowserSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Bytes still queued toward the client — the back-pressure signal. */
  readonly bufferedAmount: number;
}

/** Browser-chosen pane id. Kept short because it travels namespaced (see below)
 *  and the protocol caps a termId at 64 characters. */
const CLIENT_TERM_ID = /^[A-Za-z0-9_-]{1,32}$/;

interface Pane {
  clientTermId: string;
  /** What the agent knows it by: another one each time an agent is asked to open it (`nextAgentTermId`). */
  agentTermId: string;
  kind: "session" | "shell";
  session: string | null;
  /** Bytes the RELAY dropped for back-pressure (never mixed into the agent's count). */
  droppedBytes: number;
  openedAt: number;
  /**
   * The frame that opened it, kept so the pane can be opened AGAIN on the same terms.
   *
   * ⚠ THIS IS WHAT LETS AN AGENT RESTART BE SURVIVABLE. The default target is a multiplexer
   * session that outlives the agent, so after a reattach the same `open` produces the same
   * session — the work was never gone, only the socket to it.
   */
  open: Extract<TerminalClientFrame, { type: "open" }>;
  /** Set while no agent can be asked to open it: it is away, or not welcomed yet. */
  waiting: boolean;
  /** An agent was asked to open it at least once. */
  opened: boolean;
  /** What a pane opened through a team share may do; null on the person's own host. */
  grant: PaneGrant | null;
}

interface Connection {
  id: string;
  hostId: string;
  hostLabel: string;
  principal: TerminalPrincipal;
  /** The address of the browser that opened the connection; kept for the audit rows only. */
  clientAddress: string | null;
  socket: BrowserSocket;
  bufferBytes: number;
  panes: Map<string, Pane>;
  /** Counting down to giving up on an agent that has not come back. */
  graceHandle: ReturnType<typeof setTimeout> | null;
  /** Opened through a team share: a pane opens only with the grant the gateway decided for it. */
  team: boolean;
}

/**
 * Relays terminal frames between a browser socket and the host's agent.
 *
 * NAMESPACING IS THE SECURITY PROPERTY: the browser picks `termId`, so two tabs
 * (or two users) would otherwise be able to name each other's PTYs on the same
 * host. Every id is rewritten to `<connection>:<termId>:<number>` before it reaches
 * the agent and rewritten back on the way out, so a pane is addressable only by the
 * socket that opened it — no lookup table to get wrong, the id itself carries the
 * ownership.
 *
 * ⚠ THE NUMBER IS OF ONE OPEN. An agent still sends the last output and the `exit` of a
 * terminal after it was told to close it, and an older page opens the next one under the
 * same `termId`. Without the number those frames ended the new pane and showed the old
 * session's text in it. The same holds for a pane opened again after its agent was away:
 * an agent that kept running still speaks of the terminals it ended meanwhile.
 *
 * Temporary host failures close the transport so clients can reconnect with the
 * same targets. An error/exit frame ends a pane permanently and belongs only to
 * a terminal that actually failed or exited.
 */
export class TerminalRelayService {
  private readonly logger = new ProductLogger(TerminalRelayService.name);
  private readonly connections = new Map<string, Connection>();
  private unsubscribe: (() => void)[] = [];
  /** How many opens were addressed to agents. */
  private opens = 0;
  /**
   * Hold a brief agent restart on this socket. A longer outage closes the socket
   * and lets the client's existing backoff retry; it must not destroy the pane.
   */
  private graceMs = 120_000;

  constructor(private readonly registry: AgentRegistryService) {}

  /** Testing seam: the grace period a pane gets when its agent goes away. */
  setGracePeriod(ms: number): void {
    this.graceMs = ms;
  }

  /** Wire the agent-side streams. Called once by the gateway at startup. */
  attach(): void {
    if (this.unsubscribe.length > 0) return;
    this.unsubscribe.push(
      this.registry.onTerminalFrame((hostId, frame) => this.handleAgentFrame(hostId, frame)),
      this.registry.onHostDisconnect((hostId) => this.handleHostDisconnect(hostId)),
      this.registry.onHostConnect((hostId) => this.handleHostConnect(hostId)),
    );
  }

  detach(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
  }

  /** Register an authorised browser socket. Returns its connection id (the namespace). */
  openConnection(params: {
    socket: BrowserSocket;
    hostId: string;
    hostLabel: string;
    principal: TerminalPrincipal;
    bufferBytes: number;
    /** Resolved by the API for the request that opened the connection; null when unknown. */
    clientAddress?: string | null;
    /** Opened through a team share (`team-terminal.ts`). */
    team?: boolean;
  }): string {
    // 6 bytes: short enough to keep `<prefix>:<termId>` inside the protocol's
    // 64-char cap, wide enough that concurrent connections do not collide.
    const id = randomBytes(6).toString("hex");
    this.connections.set(id, {
      id,
      hostId: params.hostId,
      hostLabel: params.hostLabel,
      principal: params.principal,
      clientAddress: params.clientAddress ?? null,
      socket: params.socket,
      bufferBytes: params.bufferBytes,
      panes: new Map(),
      graceHandle: null,
      team: params.team === true,
    });
    return id;
  }

  /**
   * Frame from the browser. Never throws — a bad frame costs that frame only.
   *
   * `grant` is what the gateway decided for an `open` on a connection opened through a team share; the
   * `open` frame it comes with is already rewritten to it. Without one such a connection opens nothing.
   */
  handleClientFrame(connectionId: string, raw: unknown, grant?: PaneGrant): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    const parsed = safeParse(terminalClientFrameSchema, raw);
    if (!parsed.ok) {
      this.logger.warn(`Invalid terminal frame connection=${connectionId}: ${parsed.error}`);
      this.send(connection, { type: "error", termId: "", message: `invalid frame: ${parsed.error}` });
      return;
    }
    const frame = withSessionId(parsed.data);
    if (!CLIENT_TERM_ID.test(frame.termId)) {
      this.send(connection, { type: "error", termId: frame.termId, message: "invalid termId" });
      return;
    }

    if (frame.type === "open") {
      if (connection.team && !grant) {
        this.send(connection, { type: "error", termId: frame.termId, message: "SESSION_NOT_FOUND" });
        return;
      }
      this.openPane(connection, frame, connection.team && grant ? grant : null);
      return;
    }

    const pane = connection.panes.get(frame.termId);
    if (!pane) {
      // Cleanly ends this pane (not the whole socket — other panes on the same
      // connection are healthy and killing them would lose their scrollback).
      this.send(connection, { type: "error", termId: frame.termId, message: "unknown terminal" });
      this.send(connection, { type: "exit", termId: frame.termId, code: null });
      return;
    }

    if (frame.type === "close") {
      this.registry.sendToHost(connection.hostId, { type: "terminal", frame: { ...frame, termId: pane.agentTermId } });
      this.closePane(connection, pane, "client");
      return;
    }
    // ⚠ NOTHING IS TYPED INTO A PANE WHOSE AGENT IS AWAY. The id it would be addressed to no
    // longer exists on any host, and a `resize` for it would be answered by an error frame that
    // ends the pane this hold exists to keep.
    if (pane.waiting) return;
    if (pane.grant && !allowedThroughShare(pane.grant, frame)) return;
    this.forward(connection, { ...frame, termId: pane.agentTermId });
  }

  /**
   * The views with the panes open through this relay counted in `attached`. A host counts its viewers once per report,
   * so a session somebody opened a moment ago still reads 0 there, and would look like one nobody is at. Never fewer
   * than the host said: it also counts what does not come through here, such as a person's own tmux client.
   */
  countOpenPanes<View extends { id: string; sessions: MuxSession[] }>(views: View[]): View[] {
    const open = new Map<string, Pane["open"]["target"][]>();
    for (const { hostId, panes } of this.connections.values()) {
      if (panes.size > 0) open.set(hostId, [...(open.get(hostId) ?? []), ...[...panes.values()].map((pane) => pane.open.target)]);
    }
    return views.map((view) => {
      const targets = open.get(view.id);
      if (!targets) return view;
      const sessions = view.sessions.map((session) => {
        const panes = targets.filter((target) => showsSession(target, session)).length;
        return panes > session.attached ? { ...session, attached: panes } : session;
      });
      return { ...view, sessions };
    });
  }

  /** The panes of a connection opened through a team share, with the session each names now, its target and whether it reads only. */
  teamPanes(connectionId: string): { termId: string; sessionKey: string; readOnly: boolean; target: Pane["open"]["target"] }[] {
    const connection = this.connections.get(connectionId);
    if (!connection?.team) return [];
    return [...connection.panes.values()].map((pane) => ({
      termId: pane.clientTermId,
      sessionKey: pane.open.target.backend === "native" ? pane.open.target.sessionId ?? "" : "",
      readOnly: pane.grant?.readOnly === true,
      target: pane.open.target,
    }));
  }

  /**
   * A pane whose share went down while it was open keeps no more than `now` from then on: at `view` it
   * reads only, and without the whole host to operate it names its own session alone. Never widens: more
   * takes opening the pane again.
   *
   * A pane gone to `view` is opened passive again if its agent comes back; until then the agent may still
   * count it as a viewer that sized the session, but nothing it sends reaches the session any more. The
   * browser is told at once (`access`, read-only), so the pane stops offering input the relay now drops.
   */
  narrowPane(connectionId: string, termId: string, now: PaneGrant): void {
    const connection = this.connections.get(connectionId);
    const pane = connection?.panes.get(termId);
    if (!connection || !pane?.grant) return;
    const wentReadOnly = !pane.grant.readOnly && now.readOnly;
    const readOnly = pane.grant.readOnly || now.readOnly;
    const sessionId = pane.grant.sessionId ?? now.sessionId;
    if (readOnly === pane.grant.readOnly && sessionId === pane.grant.sessionId) return;
    pane.grant = { readOnly, sessionId, via: readOnly ? { ...now.via, level: "view" } : now.via };
    const target = { ...pane.open.target };
    if (readOnly) target.passive = true;
    // Reopened after its agent comes back, it attaches its session and starts none.
    if (sessionId !== null && target.backend === "native") target.intent = "attach";
    pane.open = { ...pane.open, target };
    if (wentReadOnly) this.send(connection, { type: "access", termId, readOnly: true });
  }

  /** Ends one pane whose share is gone, as the agent ending it would: the session goes on. */
  endPane(connectionId: string, termId: string): void {
    const connection = this.connections.get(connectionId);
    const pane = connection?.panes.get(termId);
    if (!connection || !pane) return;
    this.registry.sendToHost(connection.hostId, { type: "terminal", frame: { type: "close", termId: pane.agentTermId } });
    // Not `SESSION_NOT_FOUND`: the session goes on, the person's access to it ended.
    this.send(connection, { type: "error", termId, message: PANE_ACCESS_ENDED });
    this.send(connection, { type: "exit", termId, code: null });
    connection.panes.delete(termId);
    void this.audit(connection, pane, "terminal.close", "access-ended");
  }

  /** Frame from the agent, addressed by the namespaced id. One of an open that is over belongs to nobody. */
  handleAgentFrame(hostId: string, frame: TerminalServerFrame): void {
    const separator = frame.termId.indexOf(":");
    if (separator <= 0) return; // not one of ours (or a malformed echo)
    const connection = this.connections.get(frame.termId.slice(0, separator));
    const clientTermId = frame.termId.slice(separator + 1).split(":", 1)[0]!;
    // Defence in depth: the namespace already implies the host, but a mismatched
    // frame must never be delivered to a socket authorised for another host.
    if (!connection || connection.hostId !== hostId) return;
    const pane = connection.panes.get(clientTermId);
    if (pane?.agentTermId !== frame.termId) return;
    // ⚠ A WAITING PANE HAS NO TERMINAL. Its agent ended the one it had when the connection dropped, and may say so
    // over the next connection, before the pane can be opened again: taken for the pane's own, that `exit` ended it.
    // Only a `ready` still counts: it names the session an open started, which must be attached and not made twice.
    if (pane.waiting && frame.type !== "ready") return;

    if (frame.type === "output") {
      this.deliverOutput(connection, pane, frame.data, frame.dropped);
      return;
    }
    // The reopen after an agent reconnect targets what the agent answered with. A tmux id
    // keeps its name: the id alone is not an identity across a host restart, and the agent
    // checks the pair. A native answer — including a tmux session the host reopened as native
    // after a restart — drops the tmux id so the reopen attaches the native UUID.
    if (frame.type === "ready" && frame.tmuxId) {
      pane.open.target = { ...pane.open.target, backend: "tmux", tmuxId: frame.tmuxId };
    }
    if (frame.type === "ready" && frame.backend === "native" && frame.sessionId) {
      pane.open.target = { ...pane.open.target, backend: "native", sessionId: frame.sessionId, intent: "attach", tmuxId: undefined };
    }
    // What a program copied is for the person who was just using the pane. Someone who may only
    // watch was not, whatever the agent says. ⚠ Never log the text or put it in the audit record.
    if (frame.type === "clipboard" && pane.grant?.readOnly) return;
	if (frame.type === "screen" && connection.socket.bufferedAmount + Buffer.byteLength(frame.data, "utf8") > connection.bufferBytes) {
		this.retryConnection(connection); return;
	}
    this.send(connection, { ...frame, termId: clientTermId });
    // An agent error is always a refused open (SESSION_NOT_FOUND, terminal limit, …): nothing
    // runs on the host for this id, so the relay must forget the pane like an exit, or the
    // browser reopening the same slot is answered "terminal already open" forever.
    if (frame.type === "exit" || frame.type === "error") this.closePane(connection, pane, "agent");
  }

  /** Browser socket gone: kill its PTYs on the agent so nothing is left running. */
  closeConnection(connectionId: string, reason = "socket-closed"): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;
    for (const pane of connection.panes.values()) {
      this.registry.sendToHost(connection.hostId, { type: "terminal", frame: { type: "close", termId: pane.agentTermId } });
      void this.audit(connection, pane, "terminal.close", reason);
    }
    connection.panes.clear();
    this.clearGrace(connection);
    this.connections.delete(connectionId);
  }

  /**
   * Agent gone (or replaced): its PTY ids are meaningless, but the WORK IS NOT.
   *
   * ⚠ THIS USED TO END THE PANES, AND THAT WAS THE WRONG HALF OF THE TRUTH. The old ids really
   * are dead, so `error` + `exit` was correct about the agent — and wrong about the session,
   * which is the thing the person cares about: the default target is a multiplexer session that
   * outlived the agent entirely. The browser's socket never dropped either, so nothing on that
   * side ever re-opened anything, and the pane stayed frozen until somebody reloaded the page.
   * Reported from a phone, and it survived three rounds of scroll fixes because it looks exactly
   * like a gesture that does nothing.
   *
   * So the panes WAIT. Input is refused while they do (there is nothing to type into), the host
   * reads as unreachable on screen because the fleet says so, and `handleHostConnect` re-opens
   * them the moment an agent has been welcomed. If none does within the grace period, close the transport
   * so clients retry. Sending error/exit here permanently removes their saved pane targets.
   */
  private handleHostDisconnect(hostId: string): void {
    for (const connection of this.connections.values()) {
      if (connection.hostId !== hostId) continue;
      if (connection.panes.size === 0) continue;
      for (const pane of connection.panes.values()) pane.waiting = true;
      this.clearGrace(connection);
      connection.graceHandle = setTimeout(() => this.giveUp(connection.id), this.graceMs);
      this.logger.log(
        `Agent gone, holding panes connection=${connection.id} host=${connection.hostLabel} panes=${connection.panes.size}`,
      );
    }
  }

  /**
   * An agent can be asked to open terminals: open whatever was waiting, on the terms it was opened with.
   *
   * The browser's id of the pane stays and the agent gets a new one. A `session` target
   * reattaches the multiplexer and the scrollback comes back with it. A `shell` target cannot be resumed (its process died with the agent), so it
   * gets a fresh one rather than a dead pane; the label already warns that a shell is ephemeral.
   */
  private handleHostConnect(hostId: string): void {
    for (const connection of this.connections.values()) {
      if (connection.hostId !== hostId) continue;
      const waiting = [...connection.panes.values()].filter((pane) => pane.waiting);
      let reopened = 0;
      for (const pane of waiting) {
        if (namesReportedSession(pane)) {
          // Its saved tmux target came from a report of the agent that went away; opened again, a tmux id
          // the new agent does not know becomes a new session. The pane asks again once the host reported.
          this.send(connection, { type: "error", termId: pane.clientTermId, message: VIEW_RECONNECT });
          this.send(connection, { type: "exit", termId: pane.clientTermId, code: null });
          this.closePane(connection, pane, "agent");
          continue;
        }
        const passive = this.passiveRefusal(hostId, pane);
        if (passive === "later") continue;
        if (passive !== null) {
          this.send(connection, { type: "error", termId: pane.clientTermId, message: passive });
          this.send(connection, { type: "exit", termId: pane.clientTermId, code: null });
          this.closePane(connection, pane, "agent");
          continue;
        }
        if (pane.grant?.readOnly === true) {
          // A view pane on a native session asks again too: after a host restart the agent reopens a session it
          // remembers when it is attached by id, so a viewer attaches only what this agent reported running
          // (`decideOpen`). The browser asks again once the host reported.
          this.send(connection, { type: "error", termId: pane.clientTermId, message: VIEW_RECONNECT });
          this.send(connection, { type: "exit", termId: pane.clientTermId, code: null });
          this.closePane(connection, pane, "agent");
          continue;
        }
        const answer = this.openable(hostId, pane.open.target);
        if (answer === "later") continue;
        if (answer === "never") {
          this.send(connection, { type: "error", termId: pane.clientTermId, message: "NATIVE_SESSIONS_UNSUPPORTED" });
          this.closePane(connection, pane, "agent");
          continue;
        }
        // What the agent still says of the terminal this pane had is not of the one it opens now.
        pane.agentTermId = this.nextAgentTermId(connection, pane.clientTermId);
        pane.open = { ...pane.open, termId: pane.agentTermId };
        // It went away again between the event and this line; the grace timer owns it.
        if (!this.registry.sendToHost(hostId, { type: "terminal", frame: pane.open })) break;
        this.noteOpened(connection, pane);
        reopened += 1;
      }
      if (![...connection.panes.values()].some((pane) => pane.waiting)) this.clearGrace(connection);
      if (reopened === 0) continue;
      this.logger.log(
        `Agent ready, opened waiting panes connection=${connection.id} host=${connection.hostLabel} panes=${reopened}`,
      );
    }
  }

  /**
   * Whether this host's agent can be asked to open `target`: `later` until it was welcomed and, for a
   * native session, has said what it can do; `never` when what it said rules native sessions out.
   */
  /**
   * Why a view pane (passive) may not be opened again on the agent connected now, null when it may, "later" until that
   * agent said hello. Only a session that exists, attached: opened again, a shell or a new session would be started for
   * somebody who may only read. And only on an agent that keeps a viewer passive, by the version it said in its hello,
   * not the one connected when the pane first opened.
   */
  private passiveRefusal(hostId: string, pane: Pane): string | "later" | null {
    const target = pane.open.target;
    if (target.passive !== true) return null;
    if (target.kind !== "session" || target.backend !== "native" || target.intent !== "attach" || !target.sessionId) return PANE_ACCESS_ENDED;
    if (!this.registry.hasHello(hostId)) return "later";
    return knowsPassive(this.registry.agentVersion(hostId)) ? null : VIEW_NEEDS_NEWER_AGENT;
  }

  private openable(hostId: string, target: Pane["open"]["target"]): "now" | "later" | "never" {
    if (!this.registry.isWelcomed(hostId)) return "later";
    if (target.backend !== "native") return "now";
    if (!this.registry.hasHello(hostId)) return "later";
    const ability = this.registry.terminalAbility(hostId);
    return ability.nativeSessions && ability.screenProtocol === 1 ? "now" : "never";
  }

  /** The agent was asked. Remote command execution, so it is recorded before any byte is typed. */
  private noteOpened(connection: Connection, pane: Pane): void {
    void this.audit(connection, pane, "terminal.open", pane.opened ? "agent-reattached" : "opened");
    pane.waiting = false;
    pane.opened = true;
  }

  /** The brief hold expired; hand recovery back to the client's reconnect loop. */
  private giveUp(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;
    connection.graceHandle = null;
    this.retryConnection(connection);
  }

  private clearGrace(connection: Connection): void {
    if (connection.graceHandle === null) return;
    clearTimeout(connection.graceHandle);
    connection.graceHandle = null;
  }

  private openPane(connection: Connection, frame: Extract<TerminalClientFrame, { type: "open" }>, grant: PaneGrant | null): void {
    if (connection.panes.has(frame.termId)) {
      this.send(connection, { type: "error", termId: frame.termId, message: "terminal already open" });
      return;
    }
    const answer = this.openable(connection.hostId, frame.target);
    if (answer === "never") {
      this.send(connection, { type: "error", termId: frame.termId, message: "NATIVE_SESSIONS_UNSUPPORTED" });
      return;
    }
    const agentTermId = this.nextAgentTermId(connection, frame.termId);
    const forwarded: Extract<TerminalClientFrame, { type: "open" }> = { ...frame, termId: agentTermId };
    const wait = answer === "later" && this.registry.isConnected(connection.hostId);
    if (!wait && !this.registry.sendToHost(connection.hostId, { type: "terminal", frame: forwarded })) {
      // The API can be ready before its agents after a deployment. An error frame
      // would release the browser's pane before its reconnect handler can reopen it.
      this.retryConnection(connection);
      return;
    }
    const pane: Pane = {
      clientTermId: frame.termId,
      agentTermId,
      kind: frame.target.kind,
      session: frame.target.session ?? null,
      droppedBytes: 0,
      openedAt: Date.now(),
      open: forwarded,
      waiting: true,
      opened: false,
      grant,
    };
    connection.panes.set(frame.termId, pane);
    // An agent that has just connected: `handleHostConnect` opens it as soon as it can be asked.
    if (wait) connection.graceHandle ??= setTimeout(() => this.giveUp(connection.id), this.graceMs);
    else this.noteOpened(connection, pane);
  }

  /** Within the protocol's 64 characters: 12 of the connection, up to 32 of the browser's id, and the number. */
  private nextAgentTermId(connection: Connection, clientTermId: string): string {
    this.opens += 1;
    return `${connection.id}:${clientTermId}:${this.opens}`;
  }

  private closePane(connection: Connection, pane: Pane, by: "client" | "agent"): void {
    connection.panes.delete(pane.clientTermId);
    void this.audit(connection, pane, "terminal.close", by === "client" ? "closed" : "exited");
  }

  /**
   * Back-pressure. `bufferedAmount` is what the OS/ws layer still owes the client;
   * a build log outruns a slow browser and the queue is the thing that grows until
   * the process dies.
   *
   * The agent's own `dropped` is forwarded UNTOUCHED — it describes what the agent
   * dropped, and rewriting it would destroy the only honest number the pane has.
   * Relay-side drops are reported separately, in a frame the relay originates once
   * the socket drains.
   */
  private deliverOutput(connection: Connection, pane: Pane, data: string, agentDropped: number): void {
    const bytes = Buffer.byteLength(data, "utf8");
    if (connection.socket.bufferedAmount + bytes > connection.bufferBytes) {
      pane.droppedBytes += bytes;
      return;
    }
    if (pane.droppedBytes > 0) {
      this.send(connection, { type: "output", termId: pane.clientTermId, data: "", dropped: pane.droppedBytes });
      pane.droppedBytes = 0;
    }
    this.send(connection, { type: "output", termId: pane.clientTermId, data, dropped: agentDropped });
  }

  private forward(connection: Connection, frame: TerminalClientFrame): void {
    if (!this.registry.sendToHost(connection.hostId, { type: "terminal", frame })) {
      this.retryConnection(connection);
    }
  }

  private retryConnection(connection: Connection): void {
    this.closeConnection(connection.id, "host-offline");
    connection.socket.close(4001, "host offline");
  }

  private send(connection: Connection, frame: TerminalServerFrame | TerminalAccessFrame): void {
    try {
      connection.socket.send(JSON.stringify(frame));
    } catch (error) {
      this.logger.warn(`Send to browser failed connection=${connection.id}: ${String(error)}`);
    }
  }

  private async audit(connection: Connection, pane: Pane, action: string, outcome: string): Promise<void> {
    // One that only ever waited was never open, so it does not close either.
    if (action === "terminal.close" && !pane.opened) return;
    await recordAudit({
      action,
      actorId: connection.principal.userId,
      actorName: connection.principal.userName,
      actorEmail: connection.principal.userEmail,
      targetType: "host",
      targetId: connection.hostId,
      targetLabel: connection.hostLabel,
      ip: connection.clientAddress,
      metadata: {
        termId: pane.clientTermId,
        kind: pane.kind,
        session: pane.session,
        outcome,
        ...(connection.principal.apiKeyId ? { apiKeyId: connection.principal.apiKeyId } : {}),
        // Opened through a team share: the team and level that let it, as the HTTP routes' rows say (`sharedVia`).
        ...(pane.grant ? { via: pane.grant.via } : {}),
        ...(action === "terminal.close" ? { durationMs: Date.now() - pane.openedAt } : {}),
      },
    });
  }

  /** Test/inspection helpers — the relay's state is otherwise invisible. */
  paneCount(connectionId: string): number {
    return this.connections.get(connectionId)?.panes.size ?? 0;
  }

  connectionCount(): number {
    return this.connections.size;
  }
}

/** Whether a pane's target is this session: by its id once the agent named it, by its name until then. */
function showsSession(target: Pane["open"]["target"], session: MuxSession): boolean {
  const native = target.backend === "native";
  if (target.kind !== "session" || native !== (session.backend === "native")) return false;
  const id = native ? target.sessionId : target.tmuxId;
  return id ? id === (native ? session.sessionId : session.tmuxId) : target.session === session.name;
}

/**
 * What a pane opened through a share may send on. A view pane reads: its scrolling (`viewport`) and its
 * history. Typing, pasting, mouse reports (all `input`) and resizes never reach the agent, so the owner's
 * size never changes. A pane of one shared session may name no other session.
 */
function allowedThroughShare(grant: PaneGrant, frame: TerminalClientFrame): boolean {
  if (frame.type === "session-control") {
    if (grant.sessionId !== null && frame.sessionId !== grant.sessionId) return false;
    return !grant.readOnly || frame.action === "history";
  }
  if (!grant.readOnly) return true;
  return frame.type === "viewport" || frame.type === "close";
}

/**
 * A pane opened through a share that may name only a tmux session the host reported (`decideOpen`): not the
 * whole host's to operate, on a tmux target.
 */
function namesReportedSession(pane: Pane): boolean {
  const target = pane.open.target;
  return pane.grant !== null && pane.grant.sessionId !== null && target.kind === "session" && target.backend !== "native";
}
