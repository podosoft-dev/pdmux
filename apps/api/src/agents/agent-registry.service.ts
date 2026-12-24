import { ProductLogger } from "../logging/product-logger";
import { AGENT_CLOSE_REPLACED, type AgentCommandAbility, type AgentCredentialAbility, type AgentDownstream, type TerminalServerFrame, type AgentTerminalAbility } from "@pdmux/protocol";

/**
 * Minimal socket surface the registry needs. Depending on this instead of `ws`
 * keeps the relay unit-testable (and would let a future transport — SSE fallback,
 * a test double — register without touching this file).
 */
export interface AgentSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type TerminalFrameHandler = (hostId: string, frame: TerminalServerFrame) => void;

/** `replaced` distinguishes "the agent process is gone" from "it reconnected". Both
 *  invalidate live PTY ids, so both must reach the terminal relay. */
export type HostDisconnectHandler = (hostId: string, reason: "closed" | "replaced") => void;
/** Called when an agent can be asked to open terminals, including the reattach after a restart. */
export type HostConnectHandler = (hostId: string) => void;

// The close codes this server sends an agent moved to `@pdmux/protocol`: the agent
// learns why it was dropped from the number alone, which makes them a fact shared
// with another program rather than this file's business. Import them from there.

/**
 * How long a new connection may go without its hello before what is known of it stands: an agent whose hello this server
 * cannot read is then as old as it looks (`isReady`). The hello is the first frame an agent sends.
 */
export const HELLO_WAIT_MS = 30_000;

/**
 * A live agent connection and the credential it was accepted with.
 *
 * WHY THE TOKEN ID IS HERE: authorization is checked once, at the upgrade. When a
 * token is revoked afterwards, "close the socket that credential opened" is a
 * question only this map can answer — the socket itself carries no identity, and a
 * host may hold several valid tokens (a spare for a rebuild, one per operator), so
 * closing by host id would drop an agent that is using a token nobody revoked.
 */
interface AgentConnection {
  socket: AgentSocket;
  tokenId: string;
  /** The `welcome` went out on this socket. */
  welcomed: boolean;
  /** What this agent said in its hello is in the host's row too, or the database refused it (`storeHello`). */
  helloStored: boolean;
  /** When this socket was registered, on the server's clock (`connectedSince`). */
  since: number;
}

/**
 * Which hosts have an agent attached right now, and the one way to talk to them.
 *
 * IN-MEMORY ON PURPOSE, AND THEREFORE PER-PROCESS: a socket lives in exactly one
 * process, so a registry that pretended to be global would lie. Running more than
 * one API replica needs a pub/sub hop (Redis) in front of `sendToHost` — the
 * single method every caller already goes through, so that change stays local.
 */
export class AgentRegistryService {
  private readonly logger = new ProductLogger(AgentRegistryService.name);
  private readonly connections = new Map<string, AgentConnection>();
	private readonly conversationHosts = new Set<string>();
	conversationAbility(hostId: string): boolean { return this.isConnected(hostId) && this.conversationHosts.has(hostId); }
	private readonly terminalAbilities = new Map<string, AgentTerminalAbility>();
	/** The version the agent connected now said in its hello: what a pane opened or reopened on it is decided by (`agentVersion`). */
	private readonly agentVersions = new Map<string, string>();
	setTerminalAbility(hostId: string, ability: AgentTerminalAbility, agentVersion: string | null = null, conversation = false): void {
		if (conversation) this.conversationHosts.add(hostId);
		else this.conversationHosts.delete(hostId);
		this.terminalAbilities.set(hostId, ability);
		if (agentVersion === null) this.agentVersions.delete(hostId);
		else this.agentVersions.set(hostId, agentVersion);
		if (this.isWelcomed(hostId)) this.emitConnect(hostId);
	}
	/** The connected agent's version from its hello; null while none is connected or it has not said hello. */
	agentVersion(hostId: string): string | null { return this.isConnected(hostId) ? this.agentVersions.get(hostId) ?? null : null; }
	private readonly commandAbilities = new Map<string, AgentCommandAbility>();
	setCommandAbility(hostId: string, ability: AgentCommandAbility): void { this.commandAbilities.set(hostId, ability); }
	/** What the agent connected now said it can do with a command; null while none is connected or it has not said hello. */
	commandAbility(hostId: string): AgentCommandAbility | null { return this.isConnected(hostId) ? this.commandAbilities.get(hostId) ?? null : null; }
	private readonly credentialAbilities = new Map<string, AgentCredentialAbility | null>();
	/** ⚠ BEFORE `setTerminalAbility`, which tells the connect subscribers. */
	setCredentialAbility(hostId: string, ability: AgentCredentialAbility | null): void { this.credentialAbilities.set(hostId, ability); }
	/** Which credentials the agent connected now can keep: null when it knows of none, undefined before its hello or while none is connected. */
	credentialAbility(hostId: string): AgentCredentialAbility | null | undefined { return this.isConnected(hostId) ? this.credentialAbilities.get(hostId) : undefined; }
	private readonly aiCliAbilities = new Map<string, boolean>();
	/** ⚠ BEFORE `setTerminalAbility`, as `setCredentialAbility` is. */
	setAiCliAbility(hostId: string, installs: boolean): void { this.aiCliAbilities.set(hostId, installs); }
	/** Whether the agent connected now installs AI CLIs; undefined before its hello or while none is connected. */
	installsAiClis(hostId: string): boolean | undefined { return this.isConnected(hostId) ? this.aiCliAbilities.get(hostId) : undefined; }
	hasHello(hostId: string): boolean { return this.terminalAbilities.has(hostId); }
	terminalAbility(hostId: string): AgentTerminalAbility { return this.isConnected(hostId) ? this.terminalAbilities.get(hostId) ?? { nativeSessions: false, screenProtocol: 0 } : { nativeSessions: false, screenProtocol: 0 }; }
  private readonly terminalHandlers = new Set<TerminalFrameHandler>();
  private readonly disconnectHandlers = new Set<HostDisconnectHandler>();
  private readonly connectHandlers = new Set<HostConnectHandler>();

  /**
   * A host has at most one live agent. A second connection wins and the previous
   * socket is closed: after a network partition the old socket can stay "open" on
   * this side for minutes, and keeping it would send terminal input to a peer that
   * is never going to read it.
   *
   * `tokenId` is required rather than optional: it is the connection's identity for
   * every later authorization decision, and an optional one would be forgotten by
   * exactly the caller whose socket most needs dropping.
   */
  register(hostId: string, socket: AgentSocket, tokenId: string): void {
	this.terminalAbilities.delete(hostId);
	this.conversationHosts.delete(hostId);
	this.commandAbilities.delete(hostId);
	this.credentialAbilities.delete(hostId);
	this.aiCliAbilities.delete(hostId);
	this.agentVersions.delete(hostId);
    const existing = this.connections.get(hostId);
    if (existing && existing.socket !== socket) {
      this.logger.log(`Replace agent connection host=${hostId}`);
      this.closeQuietly(existing.socket, AGENT_CLOSE_REPLACED, "replaced by a newer connection", hostId);
      // The new agent process knows nothing about the old one's PTY ids, so open
      // panes are dead even though the host is "connected" again.
      this.emitDisconnect(hostId, "replaced");
    }
    this.connections.set(hostId, { socket, tokenId, welcomed: false, helloStored: false, since: Date.now() });
  }

  /**
   * The `welcome` went out on this socket: whatever waits for this host may go to it now.
   *
   * ⚠ NOT AT `register`, AND NOT AT THE HELLO ALONE. An agent refuses native sessions until it has
   * read the welcome, and both of those come before it: the welcome waits for the host's
   * configuration, read from the database. A terminal reopened too early was refused and ended,
   * with its session still running. An older socket's late welcome says nothing about the newer one.
   */
  noteWelcomed(hostId: string, socket: AgentSocket): void {
    const connection = this.connections.get(hostId);
    if (connection?.socket !== socket || connection.welcomed) return;
    connection.welcomed = true;
    this.emitConnect(hostId);
  }

  isWelcomed(hostId: string): boolean {
    return this.connections.get(hostId)?.welcomed ?? false;
  }

  /**
   * Stores what the agent connected now said in its hello. Until that is done the host's row (its version, its
   * capabilities) describes the agent of the connection before. One the database refuses is done too: nobody sends it again.
   */
  async storeHello(hostId: string, store: () => Promise<void>): Promise<void> {
    const connection = this.connections.get(hostId);
    try {
      await store();
    } finally {
      // The connection it came over: a newer one has still to say its own.
      if (connection) connection.helloStored = true;
    }
  }

  /**
   * Whether the server knows what the agent connected now can do, and that agent takes it: its hello was handled and the
   * welcome went out (`noteWelcomed`).
   *
   * ⚠ ASK THIS BEFORE SAYING THAT AN AGENT IS TOO OLD. A connection is here (`isConnected`) before its hello is, and what
   * is missing in between is not missing from the agent. ⚠ AND `isConnected` STAYS TRUE THEN: a configuration changed in
   * that moment is sent to the connection, or the agent never gets it.
   */
  isReady(hostId: string, now = Date.now()): boolean {
    const connection = this.connections.get(hostId);
    if (!connection) return false;
    return (connection.welcomed && connection.helloStored) || now - connection.since >= HELLO_WAIT_MS;
  }

  /** Ignores a stale unregister so a slow close cannot evict the newer socket. */
  unregister(hostId: string, socket: AgentSocket): void {
    if (this.connections.get(hostId)?.socket !== socket) return;
    this.connections.delete(hostId);
    this.emitDisconnect(hostId, "closed");
  }

  /**
   * Hang up on one host, because something the upgrade checked stopped being true.
   *
   * WHY IT EVICTS FIRST AND CLOSES SECOND: the entry must not survive a `close()`
   * that throws (a half-open socket that never fires `close` would leave the card
   * "connected" forever), and nothing should be able to write to a connection the
   * server has already decided to end. The agent's own `close` handler then finds
   * the slot empty and its `unregister` is the no-op it should be — one disconnect
   * is emitted, not two.
   *
   * Returns whether there was anything to close, so a caller can log the difference
   * between "dropped it" and "it was already gone".
   */
  closeHost(hostId: string, code: number, reason: string): boolean {
    const existing = this.connections.get(hostId);
    if (!existing) return false;
    this.connections.delete(hostId);
    this.closeQuietly(existing.socket, code, reason, hostId);
    this.emitDisconnect(hostId, "closed");
    return true;
  }

  /**
   * Hang up on the connection(s) a specific credential opened, and nothing else.
   *
   * A linear scan, deliberately: this map is "hosts with an agent attached in this
   * process", a revocation is a rare operator action, and a second index keyed by
   * token would be one more thing to keep in step with `register`/`unregister` for
   * a loop that costs nothing at fleet scale.
   *
   * Returns the hosts it closed — normally zero or one (a token belongs to one
   * host, and a host has one socket), which the caller logs as evidence.
   */
  closeForToken(tokenId: string, code: number, reason: string): string[] {
    const affected = [...this.connections.entries()]
      .filter(([, connection]) => connection.tokenId === tokenId)
      .map(([hostId]) => hostId);
    for (const hostId of affected) this.closeHost(hostId, code, reason);
    return affected;
  }

  /** Which credential a host's live connection was accepted with (null if none). */
  connectedTokenId(hostId: string): string | null {
    return this.connections.get(hostId)?.tokenId ?? null;
  }

  /** ⚠ Never throws: every caller is enforcing a decision that has already been
   *  committed to the database, and a socket that is mid-close must not turn that
   *  completed write into a 500. */
  private closeQuietly(socket: AgentSocket, code: number, reason: string, hostId: string): void {
    try {
      socket.close(code, reason);
    } catch (error) {
      this.logger.warn(`Close agent socket failed host=${hostId}: ${String(error)}`);
    }
  }

  /** Fired when a host's live socket goes away (or is replaced). */
  onHostDisconnect(handler: HostDisconnectHandler): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  /**
   * Fired when a host's agent has been welcomed, and when its hello is read after that — including
   * the reattach after a restart. What it can do is known at the second at the latest.
   *
   * ⚠ THE DISCONNECT SIDE WAS NOT ENOUGH, AND THE GAP WAS VISIBLE. A subscriber told that an
   * agent went away could only tear down what depended on it; nothing ever said the agent was
   * back, so a terminal pane stayed dead until the person reloaded the page — even though the
   * multiplexer session on the host had been running the whole time.
   */
  onHostConnect(handler: HostConnectHandler): () => void {
    this.connectHandlers.add(handler);
    return () => this.connectHandlers.delete(handler);
  }

  private emitConnect(hostId: string): void {
    for (const handler of this.connectHandlers) {
      try {
        handler(hostId);
      } catch (error) {
        this.logger.warn(`Connect subscriber failed host=${hostId}: ${String(error)}`);
      }
    }
  }

  private emitDisconnect(hostId: string, reason: "closed" | "replaced"): void {
    for (const handler of this.disconnectHandlers) {
      try {
        handler(hostId, reason);
      } catch (error) {
        this.logger.warn(`Disconnect subscriber failed host=${hostId}: ${String(error)}`);
      }
    }
  }

  isConnected(hostId: string): boolean {
    return this.connections.has(hostId);
  }

  /**
   * When the host's current connection began, in milliseconds on the server's clock; null while it has none.
   * A heartbeat received before it (`HostsService.heartbeatReceivedAt`) describes the agent as it was before.
   */
  connectedSince(hostId: string): number | null {
    return this.connections.get(hostId)?.since ?? null;
  }

  connectedHostIds(): string[] {
    return [...this.connections.keys()];
  }

  /** Returns false when the host has no agent attached — callers surface that as
   *  "host offline" rather than queueing a frame nobody will ever read. */
  sendToHost(hostId: string, frame: AgentDownstream): boolean {
    const connection = this.connections.get(hostId);
    if (!connection) return false;
    try {
      connection.socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.logger.warn(`Send to agent failed host=${hostId}: ${String(error)}`);
      return false;
    }
  }

  /** Terminal output arrives on the agent socket and belongs to a browser socket
   *  the API does not own yet (Track D). Subscribers get it without a hard link. */
  onTerminalFrame(handler: TerminalFrameHandler): () => void {
    this.terminalHandlers.add(handler);
    return () => this.terminalHandlers.delete(handler);
  }

  emitTerminalFrame(hostId: string, frame: TerminalServerFrame): void {
    for (const handler of this.terminalHandlers) {
      try {
        handler(hostId, frame);
      } catch (error) {
        // One broken subscriber must not stop the others (or kill the agent socket).
        this.logger.warn(`Terminal subscriber failed host=${hostId}: ${String(error)}`);
      }
    }
  }
}
