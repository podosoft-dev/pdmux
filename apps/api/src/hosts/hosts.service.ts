import { isUUID } from "class-validator";
import { iconFields } from "./host-icon";
import { ProductLogger } from "../logging/product-logger";
import { DataSource, In, Repository } from "typeorm";
import { normalizeAccountLabels } from "@pdmux/core";
import type { AgentHello, Heartbeat, MuxSession, UpdateStatus } from "@pdmux/protocol";
import { AgentReleaseService } from "../agents/agent-release.service";
import { AppException } from "../common/app-exception";
import { assertGrants, type CredentialGranter, type HostCredentialGate, NOBODY } from "../fleet/credential-grant";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { CreateHostDto } from "./dto/create-host.dto";
import { UpdateHostDto } from "./dto/update-host.dto";
import { Host } from "./host.entity";
import { HostGitRoot } from "./host-git-root.entity";
import { HostService } from "./host-service.entity";
import { resolveGitRoots } from "./git-roots";
import { HostClocks } from "./host-clock";
import { orderAssignments, toHostView, type HostView } from "./host-view";
import { ServiceExposure } from "../integrations/service-exposure.entity";
import { hostAiFacts, type HostAiFacts } from "./host-ai-facts";
import { sanitizeHookState } from "./hook-state";
import type { HostSession, SessionRenames } from "../terminal/session-renames";
import { assertStorable, wellFormed } from "../common/text-cut";

/** Set by the gateway so the sidebar can distinguish "beat recently" from
 *  "socket is attached right now" without the hosts module importing it. */
export type ConnectedProbe = (hostId: string) => boolean;

/**
 * Notified after a host's `enabled` flag is written.
 *
 * WHY: the gateway only checks `enabled` at the WebSocket upgrade, so disabling a
 * host used to refuse its *next* connection while the live one kept heartbeating —
 * an operator who parked a machine reasonably believes it stopped. The agents side
 * subscribes and hangs up on the socket.
 *
 * Registered from that side at startup, the same seam `setConnectedProbe` and
 * `setEnrollmentIssuer` use: `AgentsModule` already imports this module, so the
 * dependency runs one way and no `forwardRef` is needed.
 */
export type HostEnabledChangeListener = (hostId: string, enabled: boolean) => Promise<void> | void;

/**
 * Notified after a host row is deleted.
 *
 * WHY IT IS SEPARATE FROM THE ENABLED LISTENER: deleting is not "disabled, but
 * more so". The disabled host keeps its tokens, so the agent is refused and comes
 * back on a toggle; the deleted host takes its tokens with it (`onDelete:
 * CASCADE`), so the same agent is refused forever. A subscriber has to be able to
 * say which of those happened — to the socket it closes, and in the log line.
 *
 * Same registration seam and the same one-way dependency as the listener above.
 */
export type HostRemovedListener = (hostId: string) => Promise<void> | void;
/**
 * A scope's host list changed through this service: a host was registered, edited,
 * removed, re-ordered, toggled, or moved to another scope. Wired to the host event
 * bus so other browsers re-read their list at once instead of at their next poll.
 */
export interface HostListChange {
  type: `host.${string}`;
  hostId: string;
  scopeId: string;
}
export type HostListChangeListener = (change: HostListChange) => void;
export type HostRemovingListener = (hostId: string, organizationId: string) => Promise<void> | void;
/** What a removing listener leaves to be done once it is known whether the row went. */
export interface HostLeaving {
  /** Names of credentials that may still be on the machine. */
  credentialsLeft?: string[];
  /** The row is gone. */
  gone?: () => void;
  /** The row could not be deleted: the host stays. */
  stays?: () => void;
}
export type HostLeavingListener = (hostId: string, organizationId: string) => Promise<HostLeaving | void> | HostLeaving | void;
export interface RemovedHost {
  id: string;
  label: string;
  /** Present only when there are any. */
  credentialsLeft?: string[];
}
/** Who is asking, where credentials are concerned, and what to tell about the tags. */
export interface HostWrite {
  granter?: CredentialGranter;
  /** Called with a new host's id in the same turn as its write, before anything else can judge it. */
  inserted?: (hostId: string) => void;
  /** Called after a write that changed the tags. */
  tagsChanged?: (tags: { before: string[]; after: string[] }) => void;
}
export type HostViewExtension = (organizationId: string, views: HostView[]) => Promise<HostView[]>;
/**
 * The scope's hosts that are kept but not shown now: a signed-out desktop's server hosts
 * (`desktop/signed-out.ts`). To every scoped read and write here such a host does not exist.
 */
export type HiddenHosts = (organizationId: string) => Promise<ReadonlySet<string>>;
export type HostMovingListener = (hostId: string, organizationId: string) => Promise<void> | void;

/**
 * The one render of an enrollment code, handed over with the host it belongs to.
 *
 * Deliberately narrower than the enrollment view: a caller of `POST /hosts` needs
 * the secret, its identity and its deadline, and nothing else about the row.
 */
export interface IssuedEnrollment {
  id: string;
  /** Plaintext, in this one response body and nowhere else — never re-readable. */
  code: string;
  expiresAt: string;
  /** Floored at 0 by the issuer, so a UI countdown never starts negative. */
  expiresInSec: number;
}

/** Mints the code a freshly registered host is handed. Set once at startup by the
 *  enrollments service — the same late binding `setConnectedProbe` uses, and for
 *  the same reason: that service already depends on this one, so importing it here
 *  would be a circular provider. */
export type EnrollmentIssuer = (
  organizationId: string,
  hostId: string,
  createdByUserId: string | null,
  granter: CredentialGranter,
) => Promise<IssuedEnrollment>;

/**
 * What `POST /hosts` answers.
 *
 * Additive on purpose: every field a caller read before is still where it was, and
 * `enrollment` is the thing that turns "register a host" and "get its install code"
 * into one operator action instead of two requests.
 */
export interface CreatedHost extends Host {
  /** `null` when minting failed — see `issueEnrollment`. */
  enrollment: IssuedEnrollment | null;
}

/**
 * What the desktop module decides about desktop-shared rows (`desktop/desktop-links.ts`).
 * Late-bound like the other hooks here: the desktop module depends on this service.
 */
export interface DesktopLinkPolicy {
  /** Throws when an agent that authenticated with this token may not connect to this row. */
  admit(host: Host, tokenId: string): Promise<void>;
  /** Whether a presented token the gateway refused was a revoked desktop link. */
  revoked(tokenHash: string): Promise<boolean>;
  /** Which of these rows are desktop-shared: their agent's version is the desktop app's business. */
  shared(ids: readonly string[]): Promise<ReadonlySet<string>>;
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

export class HostsService {
  private readonly logger = new ProductLogger(HostsService.name);
  private connectedProbe: ConnectedProbe = () => false;
	private terminalProbe: (id: string) => AgentHello["terminal"] = () => ({ nativeSessions: false, screenProtocol: 0 });
	setTerminalProbe(probe: (id: string) => AgentHello["terminal"]): void { this.terminalProbe = probe; }
  private sessionRenames: SessionRenames | null = null;
  /** The tmux renames made through pdmux, reported on the live sessions of every view. */
  setSessionRenames(renames: SessionRenames): void { this.sessionRenames = renames; }
  private annotate(hostId: string): ((sessions: MuxSession[]) => HostSession[]) | undefined {
    const renames = this.sessionRenames;
    return renames ? (sessions) => renames.annotate(hostId, sessions) : undefined;
  }
  private enrollmentIssuer: EnrollmentIssuer | null = null;
  private enabledChangeListener: HostEnabledChangeListener = () => {};
  private removedListener: HostRemovedListener = () => {};
  private listChangeListener: HostListChangeListener = () => {};
  private readonly removingListeners: HostLeavingListener[] = [];
  private nativeConnectionGuard: (scope: string, id: string) => Promise<void> = async () => undefined;
  private movingListener: HostMovingListener = () => {};
  private linkPolicy: DesktopLinkPolicy | null = null;
  private credentialGate: HostCredentialGate | null = null;
  private readonly removingGuards: HostRemovingListener[] = [];
  private readonly movingGuards: HostMovingListener[] = [];
  private readonly viewExtensions: HostViewExtension[] = [];
  private hiddenHosts: HiddenHosts | null = null;
  /** Server time each host's stored heartbeat arrived (`heartbeatReceivedAt`). */
  private readonly beatsReceived = new Map<string, number>();
  private readonly clocks = new HostClocks();

  constructor(
    private readonly hosts: Repository<Host>,
    private readonly services: Repository<HostService>,
    // ⚠ THE REPOSITORY, NOT `HostGitRootsService` — that service depends on this
    // one (it resolves a host before touching its rows), so injecting it here
    // would close a provider cycle. The rule that turns rows into paths is a pure
    // function in `git-roots.ts` for the same reason.
    private readonly gitRoots: Repository<HostGitRoot>,
    private readonly settings: FleetSettingsService,
    private readonly releases: AgentReleaseService,
    private readonly dataSource: DataSource,
    private readonly exposures?: Repository<ServiceExposure>,
    /** What `programsOf` answers from; every host row this service sees updates it. */
    readonly aiFacts: HostAiFacts = hostAiFacts,
  ) {}

  /** Every read of a row refreshes what the AI facts know about that host. */
  private noteFacts(host: Host): Host {
    this.aiFacts.notePrograms(host.id, host.aiPrograms ?? null);
    this.aiFacts.noteLabels(host.id, host.accountLabels ?? {});
    this.aiFacts.noteUsage(host.id, host.lastHeartbeat?.usage ?? []);
    return host;
  }

  setNativeConnectionGuard(guard: (scope: string, id: string) => Promise<void>): void { this.nativeConnectionGuard = guard; }
  /** Called once at startup, on a server that keeps host credentials. */
  setCredentialGate(gate: HostCredentialGate): void { this.credentialGate = gate; }
  setDesktopLinkPolicy(policy: DesktopLinkPolicy): void { this.linkPolicy = policy; }

  /**
   * The agent gateway's check after a token resolved to this row. Without a desktop module it is
   * the native guard, as before; with one, a desktop-shared row admits its desktop link only.
   */
  async admitAgent(host: Host, tokenId: string): Promise<void> {
    if (this.linkPolicy) await this.linkPolicy.admit(host, tokenId);
    else await this.nativeConnectionGuard(host.organizationId, host.id);
  }

  async isRevokedDesktopLink(tokenHash: string): Promise<boolean> {
    return this.linkPolicy ? this.linkPolicy.revoked(tokenHash) : false;
  }

  /** Desktop-shared rows: never updated by the server, never offered an update, never outdated. */
  async desktopShared(ids: readonly string[]): Promise<ReadonlySet<string>> {
    return this.linkPolicy && ids.length > 0 ? this.linkPolicy.shared(ids) : new Set<string>();
  }

  /** Called once by the agent gateway at startup (avoids a circular provider). */
  setConnectedProbe(probe: ConnectedProbe): void {
    this.connectedProbe = probe;
  }

  /** Called once by the enrollments service at startup (same reason). */
  setEnrollmentIssuer(issuer: EnrollmentIssuer): void {
    this.enrollmentIssuer = issuer;
  }

  /** Called once by the agent disconnect service at startup (same reason). */
  setEnabledChangeListener(listener: HostEnabledChangeListener): void {
    this.enabledChangeListener = listener;
  }

  /** Called once by the agent disconnect service at startup (same reason). */
  setRemovedListener(listener: HostRemovedListener): void {
    this.removedListener = listener;
  }

  /** Called once at startup with the host event bus (same reason). */
  setListChangeListener(listener: HostListChangeListener): void {
    this.listChangeListener = listener;
  }

  /** Best-effort, after the write: a notice that fails must not undo a saved change. */
  private announce(type: HostListChange["type"], hostId: string, scopeId: string): void {
    try {
      this.listChangeListener({ type, hostId, scopeId });
    } catch (error) {
      this.logger.warn(`Announce host change failed type=${type} host=${hostId}: ${String(error)}`);
    }
  }

  /**
   * What has to be taken away before the irreversible database cascade, in the order of registration.
   * One that throws keeps the host, so what may fail for reasons outside pdmux (a tunnel) comes first.
   */
  addRemovingListener(listener: HostLeavingListener): void {
    this.removingListeners.push(listener);
  }

  /** Provider-owned resources are scope-bound and cannot silently follow a row. */
  setMovingListener(listener: HostMovingListener): void {
    this.movingListener = listener;
  }

  /**
   * A check that may refuse a removal, run BEFORE the removing listeners.
   *
   * ⚠ ORDER IS THE POINT. A removing listener deletes external resources (a tunnel, DNS) that
   * cannot be put back; a refusal that came after it would leave a host standing without them.
   * So anything that may say no says it first. Several modules may register one.
   */
  addRemovingGuard(guard: HostRemovingListener): void {
    this.removingGuards.push(guard);
  }

  /** As `addRemovingGuard`, for a move to another scope. */
  addMovingGuard(guard: HostMovingListener): void {
    this.movingGuards.push(guard);
  }

  /**
   * Adds module-owned blocks (a host's machine, its sessions' automation) to every view
   * this service returns. ⚠ A LIST, applied in order: it was one slot, and the second
   * module to set it would have silently removed the first one's block.
   */
  addViewExtension(extension: HostViewExtension): void {
    this.viewExtensions.push(extension);
  }

  /** Called once at startup, on the desktop runtime. */
  setHiddenHosts(hidden: HiddenHosts): void { this.hiddenHosts = hidden; }

  private async shown<T extends { id: string }>(organizationId: string, rows: T[]): Promise<T[]> {
    if (!this.hiddenHosts || rows.length === 0) return rows;
    const hidden = await this.hiddenHosts(organizationId);
    return hidden.size === 0 ? rows : rows.filter((row) => !hidden.has(row.id));
  }

  private async viewExtension(organizationId: string, views: HostView[]): Promise<HostView[]> {
    let out = views;
    for (const extension of this.viewExtensions) out = await extension(organizationId, out);
    return out;
  }

  /**
   * One request paints the sidebar: rows + services + the latest heartbeat's
   * probe results, already joined and ordered.
   */
  async list(organizationId: string): Promise<HostView[]> {
    const hosts = await this.shown(organizationId, await this.hosts.find({
      where: { organizationId },
      order: { sortOrder: "ASC", label: "ASC" },
    }));
    if (hosts.length === 0) return [];
    for (const host of hosts) this.noteFacts(host);
    const services = await this.services.find({
      where: { hostId: In(hosts.map((h) => h.id)) },
      order: { sortOrder: "ASC" },
    });
    const byHost = new Map<string, HostService[]>();
    for (const service of services) {
      const list = byHost.get(service.hostId) ?? [];
      list.push(service);
      byHost.set(service.hostId, list);
    }
    const roots = await this.gitRoots.find({ where: { hostId: In(hosts.map((h) => h.id)) } });
    const rootsByHost = new Map<string, HostGitRoot[]>();
    for (const root of roots) {
      rootsByHost.set(root.hostId, [...(rootsByHost.get(root.hostId) ?? []), root]);
    }
    const settings = await this.settings.resolve(organizationId);
    const exposureRows = this.exposures
      ? await this.exposures.find({ where: { hostId: In(hosts.map((host) => host.id)), provider: "cloudflare" } })
      : [];
    const exposuresByHost = new Map<string, ServiceExposure[]>();
    for (const exposure of exposureRows) {
      exposuresByHost.set(exposure.hostId, [...(exposuresByHost.get(exposure.hostId) ?? []), exposure]);
    }
    const { heartbeatSec } = settings;
    const now = Date.now();
    return this.viewExtension(organizationId, hosts.map((host) =>
      toHostView(host, byHost.get(host.id) ?? [], {
        gitRootCount: resolveGitRoots(settings, rootsByHost.get(host.id) ?? []).length,
        heartbeatSec,
        now,
        connected: this.connectedProbe(host.id),
        clockBehindMs: this.clockBehind(host.id),
		terminal: this.terminalProbe(host.id),
        latestAgentVersion: this.releases.latestFor(host.os, host.arch),
        exposures: exposuresByHost.get(host.id) ?? [],
        annotateSessions: this.annotate(host.id),
      }),
    ));
  }

  async icon(organizationId: string, id: string, imageId: string): Promise<Buffer> {
    const host = isUUID(imageId) ? await this.hosts.findOne({
      where: { id, organizationId, iconMode: "upload", iconImageId: imageId },
      select: { id: true, iconImage: true },
    }) : null;
    if (!host?.iconImage) throw new AppException("HOST_ICON_NOT_FOUND", "Host icon not found", 404);
    return Buffer.from(host.iconImage, "base64");
  }

  async getView(organizationId: string, id: string): Promise<HostView> {
    const host = await this.get(organizationId, id);
    const services = await this.services.find({ where: { hostId: host.id }, order: { sortOrder: "ASC" } });
    const roots = await this.gitRoots.find({ where: { hostId: host.id } });
    const settings = await this.settings.resolve(organizationId);
    const exposures = this.exposures
      ? await this.exposures.find({ where: { hostId: host.id, provider: "cloudflare" } })
      : [];
    const [view] = await this.viewExtension(organizationId, [toHostView(host, services, {
      gitRootCount: resolveGitRoots(settings, roots).length,
      heartbeatSec: settings.heartbeatSec,
      now: Date.now(),
      connected: this.connectedProbe(host.id),
      clockBehindMs: this.clockBehind(host.id),
		terminal: this.terminalProbe(host.id),
      latestAgentVersion: this.releases.latestFor(host.os, host.arch),
      exposures,
      annotateSessions: this.annotate(host.id),
    })]);
    if (!view) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    return view;
  }

  /**
   * How many hosts in this scope are already running a given build.
   *
   * This is the canary precondition for a fleet-wide update, and the row is
   * better evidence than it looks: `agentVersion` is written by `applyHello`,
   * which only runs on a connection the agent completed. A host that swapped to a
   * broken build never gets that far (it rolls itself back and reports the old
   * version), so a non-zero count means some machine ran this exact build and
   * came back.
   */
  async countAtAgentVersion(organizationId: string, agentVersion: string): Promise<number> {
    return this.hosts.count({ where: { organizationId, agentVersion } });
  }

  /**
   * Just the ids in a scope — one row-shaped read, no services, no heartbeat, no
   * release lookup.
   *
   * A fan-out (config push after a settings change) needs "who is in this scope",
   * not a card to draw, and `list()` would build a HostView per host to answer it.
   */
  async listIds(organizationId: string): Promise<string[]> {
    const rows = await this.hosts.find({ where: { organizationId }, select: { id: true } });
    return (await this.shown(organizationId, rows)).map((row) => row.id);
  }

  /** The scope's hosts as stored, last reports included, in the order `list` has; `label` narrows to the one of that name. */
  async reported(organizationId: string, label?: string): Promise<Host[]> {
    return this.shown(organizationId, await this.hosts.find({ where: { organizationId, ...(label !== undefined ? { label } : {}) }, order: { sortOrder: "ASC", label: "ASC" } }));
  }

  /** Scoped read. Every caller goes through this — there is no unscoped `findOne`
   *  on the request path, which is what keeps org A out of org B's rows. */
  async get(organizationId: string, id: string, native = false): Promise<Host> {
    const host = await this.hosts.findOne({ where: { id, organizationId } });
    if (!host || (await this.shown(organizationId, [host])).length === 0) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (native) await this.nativeConnectionGuard(organizationId, id);
    return this.noteFacts(host);
  }

  /** Unscoped lookup for the agent gateway, which authenticates by token, not session. */
  async getById(id: string, native = false): Promise<Host | null> {
    const host = await this.hosts.findOne({ where: { id } });
    if (host && native) await this.nativeConnectionGuard(host.organizationId, id);
    return host ? this.noteFacts(host) : null;
  }

  /** A write that touches a host's tags or scope. ⚠ NOT RE-ENTRANT: nothing inside may start another for the same scope. */
  private writing<T>(organizationIds: readonly string[], work: () => Promise<T>): Promise<T> {
    return this.credentialGate ? this.credentialGate.writing(organizationIds, work) : work();
  }

  /**
   * Whoever holds an enrollment code or an agent token of a host is that host, so for one that receives credentials
   * only somebody who may grant them can have one made.
   */
  async assertMayHandOut(organizationId: string, hostId: string, granter: CredentialGranter): Promise<void> {
    if (!this.credentialGate || granter.mayGrant(organizationId) || !(await this.credentialGate.receives(organizationId, hostId))) {
      granter.shown?.([], null);
      return;
    }
    await assertGrants(granter, organizationId, { code: "HOST_HOLDS_CREDENTIALS", message: "This host receives credentials: a signed-in fleet administrator has to do this", status: 403 });
    await this.credentialGate.judgeHandOut(organizationId, hostId, granter);
  }

  /** What `create` (`hostId` null) and `update` would refuse; `granter.shown` hears which credentials they move. Writes nothing. */
  async judgeWrite(organizationId: string, hostId: string | null, dto: Pick<UpdateHostDto, "label" | "address" | "description" | "tags">, granter: CredentialGranter): Promise<void> {
    assertStorable({ label: dto.label, address: dto.address, description: dto.description, tags: dto.tags });
    const host = hostId === null ? null : await this.get(organizationId, hostId);
    if (dto.label !== undefined && dto.label !== host?.label) await this.assertLabelFree(organizationId, dto.label, host?.id ?? null);
    const [own, tags] = [host?.tags ?? [], dto.tags ?? []];
    if (dto.tags !== undefined && !sameTags(own, tags)) {
      await this.judgeTags(organizationId, host?.id ?? null, own, tags, granter);
    }
  }

  /** ⚠ ALSO WHEN A TAG ONLY GOES: it may have kept a credential from being sent (`gaining` in `HostCredentialsService`). */
  private async judgeTags(organizationId: string, hostId: string | null, own: readonly string[], tags: readonly string[], granter: CredentialGranter): Promise<void> {
    if (this.credentialGate && !sameTags(own, tags)) await this.credentialGate.judgeTags(organizationId, hostId, tags.filter((tag) => !own.includes(tag)), tags, granter);
    else granter.shown?.([], own);
  }

  /** Whether this host is assigned a credential, or a new one with these tags would be. */
  async wouldReceiveCredentials(organizationId: string, { hostId, tags = [] }: { hostId?: string; tags?: readonly string[] }): Promise<boolean> {
    if (!this.credentialGate) return false;
    return (await this.credentialGate.carrying(organizationId, tags)).length > 0
      || (hostId !== undefined && await this.credentialGate.receives(organizationId, hostId));
  }

  async create(organizationId: string, dto: CreateHostDto, { granter = NOBODY, inserted }: HostWrite = {}): Promise<Host> {
    assertStorable({ label: dto.label, address: dto.address, description: dto.description, tags: dto.tags });
    const saved = await this.writing([organizationId], () => this.insertHost(organizationId, dto, granter, inserted));
    this.announce("host.created", saved.id, organizationId);
    return saved;
  }

  private async insertHost(organizationId: string, dto: CreateHostDto, granter: CredentialGranter, inserted?: HostWrite["inserted"]): Promise<Host> {
    await this.assertLabelFree(organizationId, dto.label, null);
    const tags = dto.tags ?? [];
    await this.judgeTags(organizationId, null, [], tags, granter);
    const sortOrder = dto.sortOrder ?? (await this.nextSortOrder(organizationId));
    const host = this.hosts.create({
      organizationId,
      label: dto.label,
      ...iconFields(dto),
      address: dto.address ?? null,
      description: dto.description ?? null,
      tags,
      sortOrder,
      enabled: dto.enabled ?? true,
      capabilities: [],
      connectorCapabilities: { cloudflared: false },
    });
    const saved = await this.hosts.save(host);
    inserted?.(saved.id);
    delete saved.iconImage;
    if (tags.length > 0) await this.credentialGate?.settled(organizationId);
    return saved;
  }

  /**
   * Register a host AND hand over the code that turns it into a machine.
   *
   * WHY THEY ARE ONE CALL: a row in a table is not a host. The step that makes it
   * one is a command run on the box, and that command needs a code — so an
   * operator who registered a host had to make a second request before they had
   * anything to copy. One action, one thing to paste.
   */
  async createWithEnrollment(
    organizationId: string,
    dto: CreateHostDto,
    createdByUserId: string | null,
    write: HostWrite = {},
  ): Promise<CreatedHost> {
    const host = await this.create(organizationId, dto, write);
    // Told already, for a host that had no id yet: the code gives what its tags do.
    const granter = { ...(write.granter ?? NOBODY), shown: undefined };
    return { ...host, enrollment: await this.issueEnrollment(organizationId, host.id, createdByUserId, granter) };
  }

  /**
   * Mint a code for a host that already exists, and never let that mint undo it.
   *
   * THE HOST IS THE DURABLE THING. A code lives 15 minutes and is one click away
   * from being replaced, so a failed mint answers with the host and a null code —
   * rethrowing would turn a registration the operator completed into a 5xx and
   * (worse, if it were ever wrapped in a transaction) throw the row away for the
   * sake of a secret that is regenerated by a button already on their screen.
   */
  private async issueEnrollment(
    organizationId: string,
    hostId: string,
    createdByUserId: string | null,
    granter: CredentialGranter,
  ): Promise<IssuedEnrollment | null> {
    const issuer = this.enrollmentIssuer;
    if (!issuer) {
      this.logger.warn(`Register host ${hostId} without an enrollment code: no issuer is wired`);
      return null;
    }
    try {
      return await issuer(organizationId, hostId, createdByUserId, granter);
    } catch (error) {
      this.logger.warn(`Register host ${hostId} without an enrollment code: ${String(error)}`);
      return null;
    }
  }

  async update(organizationId: string, id: string, dto: UpdateHostDto, { granter = NOBODY, tagsChanged }: HostWrite = {}): Promise<Host> {
    assertStorable({
      label: dto.label, address: dto.address, description: dto.description, tags: dto.tags,
      accountLabels: dto.accountLabels && typeof dto.accountLabels === "object" ? Object.values(dto.accountLabels) : undefined,
    });
    const { saved, before } = await this.writing([organizationId], () => this.writeHost(organizationId, id, dto, granter));
    this.noteFacts(saved);
    if (!sameTags(before, saved.tags)) tagsChanged?.({ before, after: saved.tags });
    // `PATCH /hosts/:id {enabled:false}` is the toggle most operators actually use,
    // so it has to enforce the flag exactly like the dedicated endpoint below.
    if (dto.enabled !== undefined) await this.notifyEnabledChanged(saved.id, saved.enabled);
    this.announce("host.edited", saved.id, organizationId);
    return saved;
  }

  private async writeHost(organizationId: string, id: string, dto: UpdateHostDto, granter: CredentialGranter): Promise<{ saved: Host; before: string[] }> {
    const host = await this.get(organizationId, id);
    const before = host.tags ?? [];
    if (dto.label !== undefined && dto.label !== host.label) {
      await this.assertLabelFree(organizationId, dto.label, host.id);
      host.label = dto.label;
    }
    if (dto.address !== undefined) host.address = dto.address ?? null;
    if (dto.description !== undefined) host.description = dto.description ?? null;
    await this.judgeTags(organizationId, host.id, before, dto.tags ?? before, granter);
    if (dto.tags !== undefined) host.tags = dto.tags;
    if (dto.sortOrder !== undefined) host.sortOrder = dto.sortOrder;
    if (dto.enabled !== undefined) host.enabled = dto.enabled;
    Object.assign(host, iconFields(dto, host));
    if (dto.accountLabels !== undefined) host.accountLabels = normalizeAccountLabels(dto.accountLabels);
    const saved = await this.hosts.save(host);
    delete saved.iconImage;
    if (!sameTags(before, saved.tags)) await this.credentialGate?.settled(organizationId);
    return { saved, before };
  }

  /**
   * Delete the row, then hang up on the agent that was reporting into it.
   *
   * WHY THE DELETE GOES FIRST: it is the thing the operator asked for, and it is
   * the thing that can still fail. Closing first would drop a live agent for a host
   * that a failing delete leaves standing — a disconnect nobody asked for, on a
   * machine that is still in the fleet. Deleting first means the socket is only
   * closed once there is nothing left for it to report into.
   *
   * The other direction has no such cost: the row is already gone when the listener
   * runs, so a `close()` that throws is logged and swallowed (see `notifyRemoved`),
   * and the registry evicts before it closes — a socket that refuses to die is
   * still off the card and can no longer be written to.
   */
  async remove(organizationId: string, id: string): Promise<RemovedHost> {
    const host = await this.get(organizationId, id);
    for (const guard of this.removingGuards) await guard(host.id, organizationId);
    const leaving: HostLeaving[] = [];
    try {
      for (const listener of this.removingListeners) leaving.push((await listener(host.id, organizationId)) ?? {});
      await this.hosts.delete({ id: host.id });
    } catch (error) {
      for (const { stays } of leaving) stays?.();
      throw error;
    }
    this.aiFacts.forget(host.id);
    await this.notifyRemoved(host.id);
    for (const { gone } of leaving) gone?.();
    this.announce("host.removed", host.id, organizationId);
    const credentialsLeft = leaving.flatMap((one) => one.credentialsLeft ?? []);
    return { id: host.id, label: host.label, ...(credentialsLeft.length > 0 ? { credentialsLeft } : {}) };
  }

  async setEnabled(organizationId: string, id: string, enabled: boolean): Promise<Host> {
    // The whole row is saved, tags included, so it takes its turn with the writes that change them.
    const saved = await this.writing([organizationId], async () => {
      const host = await this.get(organizationId, id);
      host.enabled = enabled;
      return this.hosts.save(host);
    });
    await this.notifyEnabledChanged(saved.id, saved.enabled);
    this.announce("host.edited", saved.id, organizationId);
    return saved;
  }

  /**
   * Fired on every write of the flag, not only on a transition.
   *
   * Re-disabling an already-disabled host that somehow has a socket attached should
   * still hang up on it — an operator pressing the toggle again is asking for the
   * state to be true, not for a diff to be applied.
   *
   * ⚠ THE ROW IS ALREADY SAVED. Same contract as the fleet-settings and
   * host-services listeners: a subscriber that throws is logged and swallowed,
   * because a socket's problems must not turn a completed write into a 5xx.
   */
  private async notifyEnabledChanged(hostId: string, enabled: boolean): Promise<void> {
    try {
      await this.enabledChangeListener(hostId, enabled);
    } catch (error) {
      this.logger.warn(`Enforcing enabled=${enabled} on the live agent failed host=${hostId}: ${String(error)}`);
    }
  }

  /**
   * ⚠ THE ROW IS ALREADY GONE — and unlike the enabled flag, it cannot be put back
   * by pressing the toggle again. A subscriber that throws must therefore never
   * turn a completed delete into a 5xx the operator reads as "it is still there".
   */
  private async notifyRemoved(hostId: string): Promise<void> {
    try {
      await this.removedListener(hostId);
    } catch (error) {
      this.logger.warn(`Disconnecting the agent of a deleted host failed host=${hostId}: ${String(error)}`);
    }
  }

  async reorder(organizationId: string, ids: string[]): Promise<HostView[]> {
    const rows = await this.shown(organizationId, await this.hosts.find({ where: { organizationId }, select: { id: true } }));
    const { assignments, missing } = orderAssignments(ids, new Set(rows.map((r) => r.id)));
    if (missing.length > 0) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    for (const assignment of assignments) {
      await this.hosts.update({ id: assignment.id, organizationId }, { sortOrder: assignment.sortOrder });
    }
    const first = assignments[0];
    if (first) this.announce("host.reordered", first.id, organizationId);
    return this.list(organizationId);
  }

  // --- agent-driven updates (no session; the gateway authenticated the token) ---

  async applyHello(hostId: string, hello: AgentHello): Promise<void> {
    // A reconnecting agent may come back to a new tmux server, where the ids start over.
    this.sessionRenames?.forget(hostId);
    const distributionId = hello.distributionId;
    await this.hosts.update(
      { id: hostId },
      {
        // ⚠ THE AGENT'S WORDS: PostgreSQL refuses a NUL in these columns and the frame handler would throw.
        agentVersion: wellFormed(hello.agentVersion),
        // Recorded because the version state treats a wire-contract mismatch as
        // `incompatible`, and only the agent knows which contract it speaks.
        agentProtocolVersion: hello.protocolVersion,
        os: wellFormed(hello.os),
        distributionId: hello.os === "linux" && distributionId && /^[a-z0-9._-]{1,64}$/.test(distributionId) ? distributionId : null,
        arch: wellFormed(hello.arch),
        capabilities: hello.capabilities,
        connectorCapabilities: hello.connectors,
        // Empty is what an agent built before this field sends, and it is also a real
        // answer from one that found no routable interface. Either way it is not an
        // address, so it is stored as the absence rather than as "".
        agentAddress: wellFormed(hello.address.trim()) || null,
        // Only a look replaces a look: an agent that has not looked yet (or never
        // will) leaves the last one standing rather than erasing it.
        ...(hello.aiPrograms ? { aiPrograms: hello.aiPrograms } : {}),
        lastSeenAt: new Date(),
      },
    );
    if (hello.aiPrograms) this.aiFacts.notePrograms(hostId, hello.aiPrograms);
  }

  /**
   * Newest update progress/outcome for a host.
   *
   * `lastSeenAt` moves with it: the frame arrived on a live socket, so the agent
   * is demonstrably here — the same reason `pong` touches it.
   */
  async applyUpdateStatus(hostId: string, update: UpdateStatus): Promise<void> {
    await this.hosts.update({ id: hostId }, { lastUpdate: update, lastSeenAt: new Date() });
  }

  /** `receivedAt` is when the frame arrived (`AgentIngestService.handle`); see `heartbeatReceivedAt`. */
  async applyHeartbeat(hostId: string, heartbeat: Heartbeat, receivedAt = Date.now()): Promise<void> {
    // A heartbeat carries a look at the AI CLIs only when it is news, so the look
    // goes to its own column and stays out of `lastHeartbeat`, which the next beat
    // replaces whole.
    // The hook state is the same: carried when it changed, so it gets its own column.
    const { aiPrograms, hookState, ...beat } = heartbeat;
    await this.hosts.update(
      { id: hostId },
      // The agent's clock decides `ts`, but lastSeenAt is the server's: a host with
      // a skewed clock would otherwise look permanently offline (or never stale).
      {
        lastHeartbeat: beat,
        lastSeenAt: new Date(),
        ...(aiPrograms ? { aiPrograms } : {}),
        ...(hookState ? { hookState: sanitizeHookState(hookState) } : {}),
      },
    );
    // After the write, so a reader that sees this time reads this beat or a newer one.
    if (receivedAt > (this.beatsReceived.get(hostId) ?? 0)) this.beatsReceived.set(hostId, receivedAt);
    this.clocks.note(hostId, beat.ts, receivedAt);
    if (aiPrograms) this.aiFacts.notePrograms(hostId, aiPrograms);
    this.aiFacts.noteUsage(hostId, beat.usage);
  }

  /**
   * When this process received the host's stored heartbeat, in milliseconds on the
   * server's clock; null until one arrives after a restart.
   *
   * ⚠ NOT `lastSeenAt`, which a pong or a git frame moves too: this is the age of the
   * sessions' activity a view shows, which a workflow wait orders against its own send
   * (`workflow-engine.ts`, `waitAgent`). Read it BEFORE the view: a beat stored between
   * the two pairs the time with an older view, never a newer one. In memory, like the
   * agent sockets: one API replica (`docs/AUTOMATION.md` §4).
   */
  heartbeatReceivedAt(hostId: string): number | null {
    return this.beatsReceived.get(hostId) ?? null;
  }

  /**
   * How far the host's clock is behind the server's (`HostView.clockBehindMs`); null until its first report after a restart, as
   * `heartbeatReceivedAt` is. The stored report cannot say it: `lastSeenAt` moves with a `hello` too, so a host back from an hour
   * away would look an hour behind.
   */
  clockBehind(hostId: string): number | null {
    return this.clocks.behind(hostId);
  }

  async touch(hostId: string): Promise<void> {
    await this.hosts.update({ id: hostId }, { lastSeenAt: new Date() });
  }

  /**
   * Move a host to another person's scope.
   *
   * WHY MOVING RATHER THAN SHARING: registration happens under whichever account
   * the person was signed in as, so a machine routinely lands in the wrong one —
   * and the answer to that is to correct the owner, not to invent a per-host
   * access list. Sharing is the expensive shape here
   * (`metricStepSec` is applied when the sample is WRITTEN, so there is exactly
   * one stream per host and no per-viewer answer to give).
   *
   * Tokens, services, repositories and samples all hang off `hostId`, so they
   * follow the row; the credential stays valid and the socket is deliberately
   * left open. Provider-owned external resources are the exception: a registered
   * moving listener refuses the move until those resources are removed. The scope is re-read
   * where it is used rather than captured on the socket, so the next heartbeat lands in the
   * new scope's settings.
   */
  async move(organizationId: string, id: string, targetEmail: string, { granter = NOBODY }: HostWrite = {}): Promise<Host> {
    const host = await this.get(organizationId, id);
    for (const guard of this.movingGuards) await guard(host.id, organizationId);
    await this.movingListener(host.id, organizationId);
    const target = await this.resolveUserScope(targetEmail);
    if (target === organizationId) {
      throw new AppException("HOST_ALREADY_IN_SCOPE", "This host is already in that account", 409);
    }
    await this.writing([organizationId, target], () => this.moveTo(organizationId, target, host.id, granter));
    // Both scopes' lists changed: the host left one and joined the other.
    this.announce("host.moved", host.id, organizationId);
    this.announce("host.moved", host.id, target);
    return this.get(target, host.id);
  }

  private async moveTo(organizationId: string, target: string, id: string, granter: CredentialGranter): Promise<void> {
    const host = await this.get(organizationId, id);
    // What it holds is the scope's it leaves, which could no longer withdraw it.
    if (await this.credentialGate?.receives(organizationId, host.id, true)) {
      throw new AppException("HOST_HOLDS_CREDENTIALS", "This host has credentials of this account; withdraw them before moving it", 409);
    }
    // Its tags mean something else in the other scope, and may carry a credential there.
    if (host.tags.length > 0) await this.credentialGate?.judgeTags(target, null, host.tags, host.tags, granter);
    // ⚠ BEFORE THE WRITE. The unique index would reject the update anyway, but a
    // constraint violation surfaces as a 500 and says nothing a person can act on;
    // this answers with the same 409 that creating a duplicate label does.
    // No exception id: in the destination scope this row is a newcomer, so any
    // row already holding the label is a genuine clash.
    await this.assertLabelFree(target, host.label, null);
    await this.hosts.update(
      { id: host.id, organizationId },
      { organizationId: target, sortOrder: await this.nextSortOrder(target) },
    );
    if (host.tags.length > 0) await this.credentialGate?.settled(target);
  }

  /**
   * An email address to the scope that account's own hosts live in.
   *
   * Read straight from better-auth's table because that is where users are — this
   * module owns no user entity, and a SELECT is the whole of it. The address is
   * lower-cased for the lookup: better-auth stores it as typed, and "the account I
   * mean" is not case-sensitive to the person typing it.
   */
  private async resolveUserScope(email: string): Promise<string> {
    const rows: { id: string }[] = await this.dataSource.query(
      'SELECT id FROM "user" WHERE lower(email) = lower($1) LIMIT 1',
      [email.trim()],
    );
    const found = rows[0];
    if (!found) throw new AppException("USER_NOT_FOUND", "No account with that email", 404);
    return `personal:${found.id}`;
  }

  private async nextSortOrder(organizationId: string): Promise<number> {
    const last = await this.hosts.findOne({
      where: { organizationId },
      order: { sortOrder: "DESC" },
      select: { id: true, sortOrder: true },
    });
    return last ? last.sortOrder + 1 : 0;
  }

  private async assertLabelFree(organizationId: string, label: string, exceptId: string | null): Promise<void> {
    const existing = await this.hosts.findOne({ where: { organizationId, label }, select: { id: true } });
    if (existing && existing.id !== exceptId) {
      throw new AppException("HOST_LABEL_TAKEN", `A host named "${label}" already exists`, 409);
    }
  }
}
