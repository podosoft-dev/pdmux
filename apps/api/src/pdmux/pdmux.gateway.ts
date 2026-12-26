import {
  AGENT_KEY_HEADER,
  type AgentDownstream,
  type AgentRefusalReason,
} from "@pdmux/protocol";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { clientAddressOf } from "../core/client-address";
import { ProductLogger } from "../logging/product-logger";
import { SERVER_VERSION } from "../version";
import { isVerifyDial, VerifyDialBudget } from "../agents/agent-verify";
import { desktopLinkRevoked as linkRevoked } from "../agents/agent-disconnect.service";
import { hashAgentToken } from "../agents/agent-token.crypto";
import type { MembershipChange, Memberships } from "../auth/memberships";
import {
  ACCESS_ENDED_CLOSE,
  ACCESS_ENDED_REASON,
  credentialsOf,
  sessionBehind,
  terminalAccess,
  type TerminalAccess,
} from "../terminal/terminal-access";
import { authorizeTerminal, type TerminalAuthResult, type TerminalPrincipal } from "../terminal/terminal-auth";
import { accessWatch } from "../terminal/access-watch";
import {
  decideOpen,
  knowsPassive,
  paneGrant,
  refusedWithoutHost,
  paneLevel,
  teamReach,
  teamTerminalDependencies,
  type TeamReach,
  type TeamTerminalDependencies,
} from "../terminal/team-terminal";
import { safeParse, terminalClientFrameSchema, type MuxSession } from "@pdmux/protocol";
import { resolveScopeId } from "../fleet/session-scope";
import { reachesTeamShares } from "../auth/session-client";
import { withSessionId } from "../terminal/session-id";
import { dropLostOrganization, type MemberCheck } from "../fleet/member-scope";
import type { PdmuxServices } from "./pdmux.services";

interface BunSocket {
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(data?: string): unknown;
}

interface AgentConnection {
  hostId: string;
  alive: boolean;
}

export interface AgentAcceptContext {
  hostId: string;
  organizationId: string;
  tokenId: string;
  tokenExpiresAt: string | null;
  verify: boolean;
}

export interface TerminalAcceptContext {
  hostId: string;
  hostLabel: string;
  principal: TerminalPrincipal;
  bufferBytes: number;
  /** What the upgrade request said about who asks, to ask again while the terminal is open. */
  credentials: Headers;
  /** The address the API resolved for the upgrade request; null when it has none. */
  clientAddress: string | null;
  /** Set when the host is reached through a team share rather than the person's own scope. */
  team?: TeamTerminal;
  /** Set when it is the person's own personal host while an organization is active (`authorizeOwnPersonalTerminal`). */
  ownPersonal?: true;
}

/** A terminal on a host reached through a team share. */
interface TeamTerminal {
  reach: TeamReach;
  /** The login that opened it, for the decisions of its panes; asked again by the access watch. */
  session: AuthSession;
}

interface TerminalConnection {
  connectionId: string;
  hostLabel: string;
  principal: TerminalPrincipal;
  credentials: Headers;
  alive: boolean;
  openedAt: number;
  hostId: string;
  team: TeamTerminal | null;
  /** The person's own personal host reached while an organization is active: asked again like a share (`ownPersonalHeld`). */
  ownPersonal: boolean;
  /** A team terminal's frames, one after another: an `open` waits for its decision, and what follows it waits too. */
  queue: Promise<void>;
}

const PING_INTERVAL_MS = 30_000;


function payload(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

export class PdmuxGateway {
  private readonly logger = new ProductLogger(PdmuxGateway.name);
  private readonly agentConnections = new Map<BunSocket, AgentConnection>();
  private readonly terminalConnections = new Map<BunSocket, TerminalConnection>();
  private readonly terminalBackpressure = new WeakSet<BunSocket>();
  private readonly verifyBudget = new VerifyDialBudget();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly access = accessWatch(() => this.checkTerminals());
  private readonly isMember: MemberCheck | undefined;

  private teamDependencies: TeamTerminalDependencies | null;

  /** `memberships` is absent in the desktop app, which has no organizations. */
  constructor(
    private readonly services: PdmuxServices,
    memberships?: Pick<Memberships, "organizationRoles">,
    team?: TeamTerminalDependencies,
  ) {
    this.teamDependencies = team ?? null;
    this.isMember = memberships
      ? async (userId, organizationId) => (await memberships.organizationRoles(userId, organizationId)) !== null
      : undefined;
  }

  start(): void {
    this.pingTimer ??= setInterval(() => this.sweep(), PING_INTERVAL_MS);
    this.access.start();
  }

  close(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.access.stop();
    for (const socket of this.agentConnections.keys()) socket.close(1001, "server shutting down");
    for (const [socket, connection] of this.terminalConnections) {
      this.services.terminalRelay.closeConnection(connection.connectionId);
      socket.close(1001, "server shutting down");
    }
    this.agentConnections.clear();
    this.terminalConnections.clear();
  }

  async authorizeAgent(request: Request): Promise<AgentAcceptContext> {
    // Refused with 503 rather than a 401 the agent would wait out as a revoked
    // token: it retries an ordinary failure on its normal backoff.
    this.services.database.assertReady();
    const presented = request.headers.get(AGENT_KEY_HEADER);
    if (!presented) {
      this.noteRefusal("missing_key", null, request);
      throw Object.assign(new Error("missing agent key"), { statusCode: 401 });
    }
    const outcome = await this.services.agentTokens.resolveOrReason(presented);
    if ("refusal" in outcome) {
      this.noteRefusal(outcome.refusal, outcome.hostId, request);
      // ⚠ THE ONE REFUSAL THAT NAMES ITSELF. A desktop link agent removes its own background
      // service on this answer and on nothing else, so it must differ from an unknown token, from
      // the 403 an older server gives an agent on a desktop-shared row, and from any outage. It
      // says only "this link was revoked" to a caller holding the secret, after the fact.
      if (await this.services.hosts.isRevokedDesktopLink(hashAgentToken(presented))) throw linkRevoked();
      throw Object.assign(new Error("invalid agent key"), { statusCode: 401 });
    }
    const host = await this.services.hosts.getById(outcome.hostId);
    if (!host) {
      this.noteRefusal("host_deleted", outcome.hostId, request);
      throw Object.assign(new Error("invalid agent key"), { statusCode: 401 });
    }
    // A desktop-shared row admits its desktop link only; any other row admits any live token.
    await this.services.hosts.admitAgent(host, outcome.token.id);
    if (!host.enabled) {
      this.noteRefusal("host_disabled", host.id, request);
      throw Object.assign(new Error("host disabled"), { statusCode: 403 });
    }
    const verify = isVerifyDial(new URL(request.url).searchParams);
    if (verify && !this.verifyBudget.allow(host.id, Date.now())) {
      throw Object.assign(new Error("too many verify dials"), { statusCode: 429 });
    }
    return {
      hostId: host.id,
      organizationId: host.organizationId,
      tokenId: outcome.token.id,
      tokenExpiresAt: outcome.token.expiresAt?.toISOString() ?? null,
      verify,
    };
  }

  async openAgent(socket: BunSocket, context: AgentAcceptContext): Promise<void> {
    const { hostId, organizationId, tokenId, tokenExpiresAt, verify } = context;
    if (!verify) {
      this.agentConnections.set(socket, { hostId, alive: true });
      this.services.agentRegistry.register(hostId, socket, tokenId);
    }
    try {
      await this.services.agentTokens.markUsed(tokenId);
      const config = await this.services.agentConfig.build(hostId, organizationId);
      this.send(socket, {
        type: "welcome",
		terminalScreenProtocol: 1,
        hostId,
        config,
        serverVersion: SERVER_VERSION,
        ...(tokenExpiresAt === null ? {} : { tokenExpiresAt }),
      });
      if (verify) {
        socket.close(1000, "verify complete");
        return;
      }
      this.services.agentRegistry.noteWelcomed(hostId, socket);
      await this.services.agentAck.ackAllRepos(hostId);
    } catch (error) {
      this.logger.error(`Open agent session failed host=${hostId}: ${String(error)}`);
      socket.close(1011, "config unavailable");
    }
  }

  agentMessage(socket: BunSocket, message: unknown): void {
    // Before anything else: frames are then handled at once, so this is the only
    // place their order of arrival is still known (`AgentIngestService.handle`).
    const receivedAt = Date.now();
    const connection = this.agentConnections.get(socket);
    if (!connection) return;
    connection.alive = true;
    const parsed = payload(message);
    if (typeof parsed === "string") {
      this.logger.warn(`Non-JSON agent frame host=${connection.hostId}`);
      return;
    }
    // Bun exits on an unhandled rejection, and every frame that is stored fails
    // while PostgreSQL is down. The socket stays open: terminals do not need it.
    void this.services.agentIngest.handle(connection.hostId, parsed, receivedAt)
      .catch((error: unknown) => this.ingestFailed(connection.hostId, error));
  }

  agentPong(socket: BunSocket): void {
    const connection = this.agentConnections.get(socket);
    if (connection) connection.alive = true;
  }

  agentClose(socket: BunSocket): void {
    const connection = this.agentConnections.get(socket);
    if (!connection) return;
    this.agentConnections.delete(socket);
    this.services.agentRegistry.unregister(connection.hostId, socket);
  }

  async authorizeTerminal(request: Request): Promise<TerminalAcceptContext> {
    this.services.database.assertReady();
    let session: AuthSession | null;
    try {
      session = await this.services.auth.session(request);
      // An organization the person was taken out of is not theirs to open a terminal in again.
      await dropLostOrganization(session, this.isMember);
    } catch (error) {
      this.logger.warn(`Terminal session lookup failed: ${String(error)}`);
      throw Object.assign(new Error("session unavailable"), { statusCode: 503 });
    }
    let result = await authorizeTerminal({
      session,
      hostId: new URL(request.url).searchParams.get("hostId"),
      hosts: this.services.hosts,
    });
    let ownPersonal = false;
    if (!result.ok && result.status === 404 && session) {
      const own = await this.authorizeOwnPersonalTerminal(session, new URL(request.url).searchParams.get("hostId"));
      if (own) {
        result = own;
        ownPersonal = own.ok;
      }
    }
    if (!result.ok) {
      const team = result.status === 404 && session ? await this.authorizeTeamTerminal(session, new URL(request.url).searchParams.get("hostId") ?? "") : null;
      if (team) return { ...team, credentials: credentialsOf(request.headers), clientAddress: clientAddressOf(request.headers) ?? null };
      throw Object.assign(new Error(result.reason), { statusCode: result.status });
    }
    const { terminalBufferBytes } = await this.services.fleetSettings.resolve(result.principal.scopeId);
    return {
      hostId: result.host.id,
      hostLabel: result.host.label,
      principal: result.principal,
      bufferBytes: terminalBufferBytes,
      credentials: credentialsOf(request.headers),
      clientAddress: clientAddressOf(request.headers) ?? null,
      ...(ownPersonal ? { ownPersonal: true as const } : {}),
    };
  }

  /** The shares' dependencies; built on first use, so a gateway that never sees a share never touches them. */
  private team(): TeamTerminalDependencies {
    this.teamDependencies ??= teamTerminalDependencies(this.services.access, this.services.dataSource);
    return this.teamDependencies;
  }

  /**
   * The person's own personal host while an organization is active, with team sharing on (`AccessService.ownScope`):
   * their own terminal, filed in their personal scope as it is with no organization active. Null otherwise.
   */
  private async authorizeOwnPersonalTerminal(session: AuthSession, hostId: string | null): Promise<TerminalAuthResult | null> {
    if (!reachesTeamShares(session)) return null;
    const personal = `personal:${String(session.user.id)}`;
    if (personal === resolveScopeId(session) || !(await this.services.access.ownScope(session, personal))) return null;
    const result = await authorizeTerminal({ session, hostId, hosts: { get: (_scope, id) => this.services.hosts.get(personal, id) } });
    if (!result.ok) return result.status === 404 ? null : result;
    return { ...result, principal: { ...result.principal, scopeId: personal } };
  }

  /**
   * A host that is not the person's own, reached through a team share: the share's level is decided
   * pane by pane. Nothing here says the host exists to somebody it is not shared with: they get the
   * same 404 as before. A key or the phone app never reaches a share (`reachesTeamShares`).
   */
  private async authorizeTeamTerminal(session: AuthSession, hostId: string): Promise<Omit<TerminalAcceptContext, "credentials" | "clientAddress"> | null> {
    if (!reachesTeamShares(session)) return null;
    let reach: TeamReach | null;
    try {
      reach = await teamReach(this.team(), session, hostId);
    } catch (error) {
      this.logger.warn(`Team terminal access check failed: ${String(error)}`);
      throw Object.assign(new Error("access unavailable"), { statusCode: 503 });
    }
    if (!reach) return null;
    const host = await this.services.hosts.get(reach.homeScope, hostId).catch(() => null);
    if (!host) return null;
    if (!host.enabled) throw Object.assign(new Error("host disabled"), { statusCode: 403 });
    const { terminalBufferBytes } = await this.services.fleetSettings.resolve(reach.homeScope);
    return {
      hostId: host.id,
      hostLabel: host.label,
      principal: {
        userId: String(session.user.id),
        userName: typeof session.user.name === "string" ? session.user.name : null,
        userEmail: typeof session.user.email === "string" ? session.user.email : null,
        scopeId: resolveScopeId(session),
      },
      bufferBytes: terminalBufferBytes,
      team: { reach, session },
    };
  }

  openTerminal(socket: BunSocket, context: TerminalAcceptContext): void {
    const thisGateway = this;
    const connectionId = this.services.terminalRelay.openConnection({
      socket: {
        send: (data) => {
          if (socket.send(data) === -1) this.terminalBackpressure.add(socket);
        },
        close: (code, reason) => socket.close(code, reason),
        get bufferedAmount(): number {
          return thisGateway.terminalBackpressure.has(socket) ? Number.MAX_SAFE_INTEGER : 0;
        },
      },
      hostId: context.hostId,
      hostLabel: context.hostLabel,
      principal: context.principal,
      bufferBytes: context.bufferBytes,
      clientAddress: context.clientAddress,
      team: context.team !== undefined,
    });
    this.terminalConnections.set(socket, {
      connectionId,
      hostLabel: context.hostLabel,
      principal: context.principal,
      credentials: context.credentials,
      alive: true,
      openedAt: Date.now(),
      hostId: context.hostId,
      team: context.team ?? null,
      ownPersonal: context.ownPersonal === true,
      queue: Promise.resolve(),
    });
    this.logger.log(`Terminal socket open connection=${connectionId} host=${context.hostLabel}${context.team ? " via=team" : ""}`);
  }

  terminalDrain(socket: BunSocket): void {
    this.terminalBackpressure.delete(socket);
  }

  terminalMessage(socket: BunSocket, message: unknown): void {
    const connection = this.terminalConnections.get(socket);
    if (!connection) return;
    const parsed = payload(message);
    if (typeof parsed === "string") {
      this.logger.warn(`Non-JSON terminal frame connection=${connection.connectionId}`);
      return;
    }
    if (!connection.team) {
      this.services.terminalRelay.handleClientFrame(connection.connectionId, parsed);
      return;
    }
    const team = connection.team;
    connection.queue = connection.queue
      .then(() => this.teamFrame(connection.connectionId, connection.hostId, team, parsed))
      .catch((error: unknown) => this.logger.warn(`Team terminal frame failed connection=${connection.connectionId}: ${String(error)}`));
  }

  /** One frame of a terminal reached through a share: an `open` is decided first, the rest the relay gates by the pane's grant. */
  private async teamFrame(connectionId: string, hostId: string, team: TeamTerminal, raw: unknown): Promise<void> {
    const parsed = safeParse(terminalClientFrameSchema, raw);
    const frame = parsed.ok ? withSessionId(parsed.data) : null;
    if (frame?.type !== "open") {
      this.services.terminalRelay.handleClientFrame(connectionId, raw);
      return;
    }
    // Whether the agent keeps a viewer passive is asked at each open, of the agent connected now (`agentVersionNow`).
    const passiveKnown = knowsPassive(await this.agentVersionNow(hostId, team.reach.homeScope));
    const decision = await decideOpen(this.team(), team.session, hostId, frame, passiveKnown, () => this.reportedNow(hostId, team.reach.homeScope));
    if (!decision.ok) {
      this.refusePane(connectionId, frame.termId, decision.message);
      return;
    }
    this.services.terminalRelay.handleClientFrame(connectionId, decision.frame, decision.grant);
  }

  /** The sessions the host reported, only from the agent connected now: a stored report is served while the host is away or rebooting. */
  private async reportedNow(hostId: string, homeScope: string): Promise<MuxSession[] | null> {
    const since = this.services.agentRegistry.connectedSince(hostId);
    // Read before the view (`heartbeatReceivedAt`): a beat stored in between pairs this time with a newer view.
    const beat = this.services.hosts.heartbeatReceivedAt(hostId);
    if (since === null || beat === null || beat < since) return null;
    return (await this.services.hosts.getView(homeScope, hostId).catch(() => null))?.sessions ?? [];
  }

  /**
   * The version of the agent connected now, from its hello. Before one said hello (or with none connected) the host's stored
   * version: the relay opens a view pane on a session only after the hello, and asks that agent's version again then.
   */
  private async agentVersionNow(hostId: string, homeScope: string): Promise<string | null> {
    return this.services.agentRegistry.agentVersion(hostId) ?? (await this.services.hosts.get(homeScope, hostId).catch(() => null))?.agentVersion ?? null;
  }

  private refusePane(connectionId: string, termId: string, message: string): void {
    for (const [socket, connection] of this.terminalConnections) {
      if (connection.connectionId !== connectionId) continue;
      try { socket.send(JSON.stringify({ type: "error", termId, message })); } catch { /* the socket is closing */ }
    }
  }

  terminalPong(socket: BunSocket): void {
    const connection = this.terminalConnections.get(socket);
    if (connection) connection.alive = true;
  }

  /**
   * Ends the terminals of somebody who left an organization, or of everybody in one that is gone, as
   * soon as it happened. Best effort by its nature (another replica's event can be lost), so every
   * open terminal is also asked again at once and every `ACCESS_RECHECK_MS`.
   */
  membershipChanged(change: Pick<MembershipChange, "kind" | "organizationId" | "userId">): void {
    // Any change of a team can end a share: terminals reached through one are asked again now.
    if (change.kind !== "member-removed" && change.kind !== "organization-deleted") {
      if ([...this.terminalConnections.values()].some((connection) => connection.team)) void this.recheckTerminals();
      return;
    }
    for (const [socket, { principal }] of [...this.terminalConnections]) {
      if (principal.scopeId !== change.organizationId) continue;
      if (change.kind === "member-removed" && principal.userId !== change.userId) continue;
      this.endTerminal(socket);
    }
    void this.recheckTerminals();
  }

  /** Asks now about every open terminal; the gateway also asks every `ACCESS_RECHECK_MS`. */
  recheckTerminals(): Promise<void> {
    return this.access.now().catch((error: unknown) => this.logger.warn(`Terminal access check failed: ${String(error)}`));
  }

  /**
   * Ends every terminal whose person signed out, was banned or lost the organization since it opened,
   * and every pane reached through a team share that no longer holds (`checkTeamTerminal`).
   */
  private async checkTerminals(): Promise<void> {
    // A screen of panes on several hosts is several sockets of one login: asked once.
    const answers = new Map<string, TerminalAccess>();
    const sessions = new Map<string, AuthSession | null>();
    for (const [socket, connection] of [...this.terminalConnections]) {
      const { principal, credentials } = connection;
      const login = JSON.stringify([principal.userId, principal.scopeId, ...credentials]);
      const access = answers.get(login) ?? await terminalAccess(
        principal,
        async () => {
          const now = await sessionBehind(this.services.auth, credentials);
          sessions.set(login, now);
          return now;
        },
        async (userId, organizationId) => !this.isMember || (await this.isMember(userId, organizationId)),
      );
      answers.set(login, access);
      if (access === "ended") this.endTerminal(socket);
      else if (access === "held" && connection.team) {
        const now = sessions.get(login);
        if (now) await this.checkTeamTerminal(socket, connection, now);
      } else if (access === "held" && connection.ownPersonal) {
        const now = sessions.get(login);
        if (now && !(await this.ownPersonalHeld(now, principal.scopeId))) this.endTerminal(socket);
      }
    }
    const unknown = [...answers.values()].filter((access) => access === "unknown").length;
    if (unknown > 0) this.logger.warn(`Terminal access not checked for ${unknown} login(s): no answer. Their terminals stay open`);
  }

  /**
   * Asks again what a terminal reached through a team share may do: the share was taken back, the person
   * or the owner left the team, the team was deleted, the switch was turned off, the host moved. A pane
   * that lost its share ends; one that went down keeps no more than it reaches now (`narrowPane`); a terminal that
   * reaches nothing on the host any more tells each pane its access ended, then closes with the access close code. A failed read ends nothing:
   * the next check asks again.
   */
  private async checkTeamTerminal(socket: BunSocket, connection: TerminalConnection, session: AuthSession): Promise<void> {
    const team = connection.team;
    if (!team) return;
    try {
      const reach = await teamReach(this.team(), session, connection.hostId);
      if (!reach || reach.homeScope !== team.reach.homeScope) {
        // Each pane first, with its own answer: the close alone is also what a signed-out login gets, and
        // the page tells that one to sign in again. The sessions go on.
        for (const pane of this.services.terminalRelay.teamPanes(connection.connectionId)) this.services.terminalRelay.endPane(connection.connectionId, pane.termId);
        this.endTerminal(socket);
        return;
      }
      team.reach = reach;
      team.session = session;
      for (const pane of this.services.terminalRelay.teamPanes(connection.connectionId)) {
        const now = await paneLevel(this.team(), session, connection.hostId, pane.sessionKey);
        if (!now || (pane.sessionKey === "" && now.host === null)) {
          this.services.terminalRelay.endPane(connection.connectionId, pane.termId);
          continue;
        }
        const grant = paneGrant(now, pane.sessionKey);
        // Gone down to view: it reads on only what a view pane opens. A shell, or a session it would start, ends now
        // rather than be started again for a reader when the agent comes back.
        const wentReadOnly = grant.readOnly && !pane.readOnly;
        if (wentReadOnly && (await refusedWithoutHost(pane.target, pane.sessionKey, now.host === null, () => this.reportedNow(connection.hostId, reach.homeScope))) !== null) {
          this.services.terminalRelay.endPane(connection.connectionId, pane.termId);
          continue;
        }
        this.services.terminalRelay.narrowPane(connection.connectionId, pane.termId, grant);
      }
    } catch (error) {
      this.logger.warn(`Team terminal access not checked connection=${connection.connectionId}: ${String(error)}`);
    }
  }

  /**
   * Whether the person's own personal terminal, opened while an organization was active, is still theirs to hold:
   * with no organization active now it is their own terminal as always; with one, only while team sharing still
   * opens their personal scope beside it (`AccessService.ownScope`). A failed read ends nothing.
   */
  private async ownPersonalHeld(session: AuthSession, personal: string): Promise<boolean> {
    if (resolveScopeId(session) === personal) return true;
    try {
      return reachesTeamShares(session) && (await this.services.access.ownScope(session, personal));
    } catch (error) {
      this.logger.warn(`Own personal terminal access not checked: ${String(error)}`);
      return true;
    }
  }

  /**
   * ⚠ THE SAME AS THE PERSON CLOSING THE TAB, as far as the host goes: the viewer leaves and the
   * session goes on. It is the organization's work, not theirs.
   */
  private endTerminal(socket: BunSocket): void {
    const connection = this.terminalConnections.get(socket);
    if (!connection) return;
    // Before the socket closes, so that nothing it still sends reaches the host.
    this.services.terminalRelay.closeConnection(connection.connectionId, "access-ended");
    this.terminalClose(socket, ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON);
    socket.close(ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON);
  }

  terminalClose(socket: BunSocket, code: number, reason: string): void {
    const connection = this.terminalConnections.get(socket);
    if (!connection) return;
    this.terminalConnections.delete(socket);
    const panes = this.services.terminalRelay.paneCount(connection.connectionId);
    this.services.terminalRelay.closeConnection(connection.connectionId);
    this.logger.log(
      `Terminal socket close connection=${connection.connectionId} host=${connection.hostLabel} ` +
      `code=${code} reason=${reason || "-"} lifetimeMs=${Date.now() - connection.openedAt} panes=${panes}`,
    );
  }

  private sweep(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const [socket, connection] of this.agentConnections) {
      if (!connection.alive) {
        socket.terminate();
        this.agentClose(socket);
        continue;
      }
      connection.alive = false;
      this.send(socket, { type: "ping", ts: now });
      try { socket.ping(); } catch { /* collected on the next pass */ }
    }
    for (const [socket, connection] of this.terminalConnections) {
      if (!connection.alive) {
        socket.terminate();
        this.terminalClose(socket, 1006, "ping timeout");
        continue;
      }
      connection.alive = false;
      try { socket.ping(); } catch { /* collected on the next pass */ }
    }
  }

  private ingestFailed(hostId: string, error: unknown): void {
    // Readiness already reports the outage; a line per frame would repeat it.
    if (error instanceof AppException && error.code === "DATABASE_UNAVAILABLE") {
      this.logger.debug(`Drop agent frame host=${hostId}: the database is unavailable`);
      return;
    }
    this.logger.warn(`Store agent frame failed host=${hostId}: ${String(error)}`);
  }

  private noteRefusal(reason: AgentRefusalReason, hostId: string | null, request: Request): void {
    void this.services.agentAuthFailures.record(reason, hostId, clientAddressOf(request.headers) ?? null);
  }

  private send(socket: BunSocket, frame: AgentDownstream): void {
    try { socket.send(JSON.stringify(frame)); } catch (error) {
      this.logger.warn(`Send to agent failed: ${String(error)}`);
    }
  }
}
