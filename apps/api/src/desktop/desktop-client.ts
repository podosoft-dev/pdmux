import { AuthenticatedWebSocket } from "./authenticated-websocket";
import { DESKTOP_BRIDGE_PATH, DESKTOP_PROTOCOL_VERSION, mapHostIds, type SyncChange, type SyncConflict, type SyncRecord, type SyncResult, type BridgeRequest } from "@pdmux/desktop-protocol";
import type { Repository } from "typeorm";
import { z } from "zod";
import { AppException } from "../common/app-exception";
import { ProductLogger } from "../logging/product-logger";
import { dto, type DtoConstructor } from "../common/dto";
import { UpdateFleetSettingsDto } from "../fleet/dto/update-fleet-settings.dto";
import { DiscoverCloudflareDto, PutCloudflareIntegrationDto } from "../integrations/dto/cloudflare.dto";
import type { AuthSession } from "../auth/auth.service";
import { DesktopConnection } from "./desktop-connection.entity";
import { DesktopService, recordHash } from "./desktop.service";
import { DesktopBridge, safeHeaders } from "./bridge";
import { hostRoute } from "./host-route";
import type { DesktopAccess } from "./signed-out";
import { terminalStream } from "./terminal-stream";
import { serverNoticePageSchema } from "./notice-relay";
import { accountOwner, type NamedPayload } from "../prefs/prefs.service";
import { decideLayout, editName, hasLanded, hasPanes, namedAs } from "./layout-merge";
import { accountFor, isHome, noteServer, outdated, upgradeAccounts, type StoredAccounts } from "./server-accounts";
import { commonForm, elsewhereSaid, formerIds, hostKeys, layoutHostIds, leaveWorkspaces, panePlaces, workspacesOf, type WorkspaceAccount, type Workspaces } from "./workspaces";

interface AccountState extends WorkspaceAccount {
  url: string; userId: string; scopeId: string;
  bases: Record<string, { hash: string; record: SyncRecord }>;
  hostIds: Record<string, string>; conflicts: SyncConflict[]; history?: Array<{ at: string; conflict: SyncConflict; choice: "local" | "server" }>;
}
/** Who ended the server sign-in: the person, or the server (its answer, or no usable sign-in left at launch). */
type EndedBy = "person" | "server";
interface ClientState extends StoredAccounts<AccountState> {
  deviceId: string;
  /**
   * Whether the desktop is signed in to the selected server; kept across restarts. ⚠ NOT WHETHER IT IS
   * CONNECTED: no network, a deploy and a gateway's 502 leave it, and the server's hosts stay shown as
   * offline. Absent in the state of an app from before it, until the shell says at launch whether it
   * holds a saved sign-in (`withSession`, `withoutSession`).
   */
  signedIn?: boolean;
  endedBy?: EndedBy;
  /** The signed-out layouts were started once (`PrefsService`): when the person deletes them all, they stay deleted. */
  signedOutSeeded?: boolean;
  /**
   * What the signed-out layouts were started from, while the first synchronization is still to come (`layoutStart`):
   * only what was changed since is carried over then (`SignedOutView.carry`).
   */
  signedOutFrom?: NamedPayload[];
  /**
   * The connection of the workspace the server moved this sign-in out of, until the app is connected again. Not
   * `workspaceLeft`, which is over as soon as the shell tries: that can fail for a while, also across a restart.
   */
  left?: string;
}
const isLayout = (key: string): boolean => key.startsWith("layout:");
const contextSchema = z.object({ version: z.literal(DESKTOP_PROTOCOL_VERSION), userId: z.string(), scopeId: z.string(), organizations: z.array(z.object({ id: z.string(), name: z.string() })).optional(), server: z.string().min(1).max(128).optional() });
const cloudUserSchema = z.object({ id: z.string(), name: z.string(), email: z.string(), image: z.string().nullable().optional(), role: z.string().nullable().optional() });
/**
 * Each server settings operation the desktop forwards, with the body schema of the
 * server route itself (`null`: no body). Sharing the DTOs keeps the two in step, and
 * nothing reaches the server that its own validation would refuse.
 */
const SERVER_SETTINGS_ROUTES = new Map<string, DtoConstructor<object> | null>([
  ["GET /fleet/settings", null], ["PUT /fleet/settings", UpdateFleetSettingsDto], ["GET /fleet/scope", null], ["GET /hosts", null],
  ["GET /integrations/cloudflare", null], ["PUT /integrations/cloudflare", PutCloudflareIntegrationDto], ["DELETE /integrations/cloudflare", null],
  ["POST /integrations/cloudflare/discover", DiscoverCloudflareDto],
]);
const ICON_LIST_PATH = "/identity-icons";
/** One picture's address, and nothing that could lead anywhere else on the server. */
const ICON_PICTURE_PATH = /^\/identity-icons\/[a-z0-9-]{1,64}\/(?:light|dark)\/[0-9a-f-]{36}$/;
/** A page waits for the list of pictures, so an unreachable server may not hold it for long. */
const ICON_TIMEOUT_MS = 3_000;
export function isServerIconPath(path: string): boolean {
  return path === ICON_LIST_PATH || ICON_PICTURE_PATH.test(path);
}
/**
 * The server's host list as the desktop shows it: the hosts of the one scope it synchronizes and opens. With team
 * sharing on, the server also lists the person's personal hosts beside an organization and the hosts teams share
 * with them (`sharing.origin`); the desktop opens none of those, so it lists none.
 */
function hostsOfScope(listed: unknown, scopeId: string): unknown {
  if (!Array.isArray(listed)) return listed;
  const origin = scopeId.startsWith("personal:") ? "personal" : "organization";
  return listed.filter((host: unknown) => {
    const sharing = host && typeof host === "object" ? (host as { sharing?: unknown }).sharing : undefined;
    if (sharing === undefined) return true;
    return !!sharing && typeof sharing === "object" && (sharing as { origin?: unknown }).origin === origin;
  });
}
function settingsBody(schema: DtoConstructor<object> | null, body: unknown): string | undefined {
  if (schema) return JSON.stringify(dto(schema, body));
  if (body !== undefined) throw new AppException("VALIDATION_ERROR", "Request validation failed: this operation takes no body", 400);
  return undefined;
}

/** The server's ids of the hosts of `account` that are deleted now: a sync names each by its key, without a value. */
function removedHosts(account: AccountState, result: SyncResult): string[] {
  const removed = new Set(account.removed ?? []);
  for (const { key, kind, value } of result.records) {
    if (kind !== "host" || value) continue;
    const id = account.hostIds[key] ?? (key.startsWith("host:server:") ? key.slice("host:server:".length) : undefined);
    if (id) removed.add(id);
  }
  return [...removed];
}

/** Injectable transport and timing keep outage recovery tests off the network. */
export interface DesktopClientOptions {
  createSocket?: (url: string, headers: Record<string, string>) => WebSocket;
  syncIntervalMs?: number;
  bridgeTimeoutMs?: number;
  iconTimeoutMs?: number;
  /**
   * The server's new personal notices, after each sync: the desktop shows its server hosts'
   * notices from its own feed. `hostIds` maps a sync key to the server's host id; `withdrawn` are
   * the ids of notices the server took back. `current` is false once the connection they came over
   * ended: asked again after any wait, before something is shown.
   */
  serverNotices?: (session: AuthSession, items: unknown[], hostIds: Readonly<Record<string, string>>, withdrawn: readonly string[], current: () => boolean) => Promise<void>;
  /** The desktop is signed in to its server, or no longer is. What the screens show changes with it. */
  signInChanged?: (session: AuthSession, signedIn: boolean) => Promise<void>;
  /** Still signed in, but to another workspace or account: what was relayed from the last one ends. */
  connectionLeft?: () => void;
}

export class DesktopClient {
  private readonly logger = new ProductLogger(DesktopClient.name);
  private state: ClientState = { deviceId: crypto.randomUUID(), selected: "", accounts: {}, layoutSets: {} };
  private session?: AuthSession;
  private localCookie = "";
  private cloudCookie = "";
  private timer?: ReturnType<typeof setInterval>;
  private socket?: WebSocket;
  private bridge?: DesktopBridge;
  private bridgeTimer?: ReturnType<typeof setTimeout>;
  private running = false;
  private epoch = 0;
  private connectionAbort = new AbortController();
  private readonly idleWaiters: Array<() => void> = [];
  private stopped = true;
  private error: string | null = null;
  private lastSync: string | null = null;
  /**
   * The server has this sign-in in another workspace than the one connected here: a change it carried out after
   * the app gave up waiting, or one the person did not ask for. Paused, and still signed in; the shell connects again.
   */
  private workspaceLeft = false;
  /** The last sync could not put this computer into the workspace: the person may not add hosts there. */
  private notShared = false;
  /** Who the server said this is, and on which connection: kept while that server is away. */
  private cloudUser: { connection: string; user: z.infer<typeof cloudUserSchema> } | null = null;
  private identityCheckedAt = 0;
  /** The server feed's cursor; null until the first read after a connect, which starts from now. */
  private noticeCursor: string | null = null;
  /** False once the server answered that it has no feed (an older server): asked again after a reconnect. */
  private noticesSupported = true;
  constructor(private readonly service: DesktopService, private readonly store: Repository<DesktopConnection>, private readonly options: DesktopClientOptions = {}) {}

  async attach(session: AuthSession, cookie: string): Promise<void> {
    if (this.session?.user.id !== session.user.id) {
      this.disconnect();
      await this.idle();
      const saved = await this.store.findOneBy({ userId: session.user.id });
      if (saved) {
        const updated = outdated(saved.state as unknown as ClientState);
        this.state = await this.current(session.user.id, saved.state);
        if (updated) {
          // Before a screen can change the rows it was decided by.
          await this.save(session.user.id);
          if (this.state.layoutHome === null) this.logger.warn("The layouts of the earlier version fit no single server account: they are sent to no server, and the signed-out layouts start from them");
        }
      }
      else { this.state = { deviceId: crypto.randomUUID(), selected: "", accounts: {}, layoutSets: {} }; await this.save(session.user.id); }
    }
    this.session = session; this.localCookie = cookie;
    this.service.origin = this.state.deviceId;
    this.service.connectionKey = this.state.selected;
  }
  /** Of any person with a state here; the attached one's from memory, so a change is seen at once. */
  async access(userId: string): Promise<DesktopAccess> {
    const state = await this.stateOf(userId);
    const signedIn = state?.signedIn === true;
    const person = state?.accounts[state.selected]?.person;
    const layouts: DesktopAccess["layouts"] = !state || !person || isHome(state, person) ? { set: "account", key: userId }
      : { set: `account:${person.slice(0, 16)}`, key: accountOwner(userId, person) };
    return { signedIn, layouts, deviceId: state?.deviceId ?? "", connectedBefore: Object.keys(state?.accounts ?? {}).length > 0,
      connection: signedIn && state.selected !== state.left ? state.selected : "", unclaimed: state?.layoutHome === null, turn: this.epoch };
  }
  /** A stored state as this version keeps it. */
  private async current(userId: string, stored: unknown): Promise<ClientState> {
    const state = stored as ClientState;
    if (outdated(state)) upgradeAccounts(state, await this.service.firstLayouts(userId));
    return state;
  }
  private async stateOf(userId: string): Promise<ClientState | undefined> {
    if (this.session?.user.id === userId) return this.state;
    const stored = (await this.store.findOneBy({ userId }))?.state;
    return stored && await this.current(userId, stored);
  }
  async signedOutSeeded(userId: string): Promise<boolean> { return (await this.stateOf(userId))?.signedOutSeeded === true; }
  async signedOutFrom(userId: string): Promise<NamedPayload[] | undefined> { return (await this.stateOf(userId))?.signedOutFrom; }
  async noteSignedOutSeeded(userId: string, from?: NamedPayload[]): Promise<void> {
    const state = await this.stateOf(userId);
    if (!state) return;
    state.signedOutSeeded = true;
    if (from && state.layoutStart !== undefined) state.signedOutFrom = from;
    await this.store.save({ userId, state: JSON.parse(JSON.stringify(state)) as Record<string, unknown> });
  }
  requireProfile(session: AuthSession): void {
    if (!this.session || session.user.id !== this.session.user.id) throw new AppException("DESKTOP_PROFILE_REQUIRED", "Use the active local profile", 404);
  }
  /** Where the hosts a layout names are while `connection` is connected (`panePlaces`). */
  async panePlaces(userId: string, connection: string, own: ReadonlySet<string>): Promise<ReturnType<typeof panePlaces>> {
    return panePlaces((await this.stateOf(userId))?.accounts ?? {}, connection, own);
  }
  hostId(key: string): string | undefined { return this.state.accounts[this.state.selected]?.hostIds[key]; }
  /** The server and workspace this desktop is connected to, whether or not it has this computer. */
  linkAccount(): { serverUrl: string; accountKey: string; userId: string } | null {
    const account = this.state.accounts[this.state.selected];
    return this.stopped || !this.session || !account ? null : { serverUrl: account.url, accountKey: this.state.selected, userId: account.userId };
  }
  /**
   * Which server row is this computer's own host, for the desktop's server link: only once the
   * desktop is signed in and a sync has mapped the host. Nothing here is secret; the main process
   * asks the server for the link itself (apps/desktop/src/server-link.ts).
   *
   * ⚠ ONLY A HOST THIS DESKTOP REGISTERED. A row another machine shared into the local workspace
   * has a binding from another origin and is never this computer.
   */
  async linkTarget(localHostId: string): Promise<{ serverUrl: string; accountKey: string; userId: string; deviceId: string; key: string; hostId: string } | null> {
    if (this.stopped || !this.session) return null;
    const account = this.state.accounts[this.state.selected];
    if (!account) return null;
    const binding = (await this.service.bindings(this.session)).find(row => row.kind === "host" && row.hostId === localHostId);
    if (binding && binding.origin !== this.state.deviceId) return null;
    const key = binding?.key ?? `host:${this.state.deviceId}:${localHostId}`;
    const hostId = account.hostIds[key];
    if (!hostId || !key.startsWith(`host:${this.state.deviceId}:`)) return null;
    return { serverUrl: account.url, accountKey: this.state.selected, userId: account.userId, deviceId: this.state.deviceId, key, hostId };
  }
  status(): object {
    const account = this.state.accounts[this.state.selected];
    const signedIn = this.state.signedIn === true;
    return { local: true, signedIn, signInEnded: !signedIn && this.state.endedBy === "server" && account !== undefined,
      connected: !this.stopped, bridgeConnected: this.socket?.readyState === WebSocket.OPEN,
      // Kept from the last connect while the server is away: the account menu still says who is signed in.
      user: signedIn && this.cloudUser?.connection === this.state.selected ? this.cloudUser.user : null,
      serverUrl: account?.url ?? null, userId: account?.userId ?? null, scopeId: account?.scopeId ?? null,
      organizations: account?.organizations ?? [], lastSync: this.lastSync, notShared: signedIn && this.notShared, workspaceLeft: this.workspaceLeft, error: this.error,
      conflicts: (account?.conflicts ?? []).filter(conflict => conflict.local.kind !== "layout").map(conflict => ({ ...conflict, label: this.hostLabel(conflict) })) };
  }
  /** The name of the host a conflict is about: a screen says that, never the key. */
  private hostLabel({ key, local, server }: SyncConflict): string | undefined {
    const host = this.state.accounts[this.state.selected]?.bases[key.replace(/^widgets:/, "")]?.record.value;
    const label = local.value?.label ?? server.value?.label ?? host?.label;
    return typeof label === "string" ? label : undefined;
  }
  private async save(userId = this.session?.user.id): Promise<void> {
    if (userId) await this.store.save({ userId, state: JSON.parse(JSON.stringify(this.state)) as Record<string, unknown> });
  }
  async connect(url: string, cookie: string): Promise<void> {
    if (!this.session) throw new AppException("DESKTOP_PROFILE_REQUIRED", "No local profile", 409);
    const startingEpoch = this.epoch;
    this.workspaceLeft = false; // Taken up: a shell that fails to connect keeps trying by itself.
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new AppException("DESKTOP_SERVER_INVALID", "Use an HTTPS server origin", 400);
    const response = await fetch(`${parsed.origin}/api/desktop/context`, { headers: { cookie }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if ((response.status === 401 || response.status === 403) && startingEpoch === this.epoch) await this.signOut("server");
    if (!response.ok) throw new AppException("DESKTOP_SERVER_UNAVAILABLE", "The server does not support desktop connections or requires login", response.status === 401 ? 401 : 409);
    const context = contextSchema.parse(await response.json());
    if (startingEpoch !== this.epoch) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    this.disconnect();
    const connectingEpoch = this.epoch;
    await this.idle();
    if (connectingEpoch !== this.epoch) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    this.connectionAbort = new AbortController();
    const key = accountFor(this.state, { origin: parsed.origin, ...context }, (account) => ({ ...account, bases: {}, hostIds: {}, conflicts: [] }));
    // The first person takes over the set an app without a server used: see `layoutStart` in `syncLayouts`.
    if (this.state.layoutHome === undefined) this.state.layoutHome = this.state.layoutStart = this.state.accounts[key]!.person;
    this.noteOrganizations(key, context.organizations);
    // The server is there, and the sync below asks it again; what it said an unknown time ago could drop a pane.
    delete this.state.accounts[key]!.elsewhere;
    const signedInBefore = this.state.signedIn === true;
    const moved = this.state.selected !== key;
    this.state.selected = key; this.service.connectionKey = key; delete this.state.left;
    this.state.signedIn = true; delete this.state.endedBy;
    this.cloudCookie = cookie; this.stopped = false;
    this.noticeCursor = null; this.noticesSupported = true;
    await this.save();
    if (moved) this.notShared = false;
    if (!signedInBefore) await this.tellSignIn(true);
    else if (moved) this.options.connectionLeft?.();
    if (connectingEpoch !== this.epoch) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    // Start recovery before the first sync: a deployment can interrupt it after
    // context/login succeeded. A temporary failure must not strand a signed-in client.
    this.timer = setInterval(() => {
      void this.sync().catch(() => undefined);
      this.openBridge();
    }, this.options.syncIntervalMs ?? 5_000);
    try { await this.sync(); } catch (error) { if (this.stopped) throw error; }
    if (connectingEpoch !== this.epoch || this.stopped) return;
    this.openBridge();
  }
  /** A server that does not list them (`undefined`) says nothing about what the person left. */
  private noteOrganizations(key: string, organizations: Array<{ id: string; name: string }> | undefined): void {
    this.state.accounts[key]!.organizations = organizations ?? [];
    if (organizations) leaveWorkspaces(this.state.accounts, key, organizations);
  }
  private async idle(): Promise<void> { if (this.running) await new Promise<void>(resolve => this.idleWaiters.push(resolve)); }
  /**
   * The sign-in is over. The server's hosts, their terminals and the account's layouts leave the
   * screens; nothing is deleted. Only the first reason is kept: the shell says "disconnect" before it
   * opens a new sign-in and when that is given up, which must not hide why the last one ended.
   */
  async signOut(endedBy: EndedBy): Promise<void> {
    this.disconnect();
    if (!this.session || this.state.signedIn === false) return;
    // Nobody signed out of a state that only waits for its first connect (an updated app).
    if (endedBy === "person" && this.state.signedIn !== true) return;
    this.state.signedIn = false; this.state.endedBy = endedBy;
    const told = this.tellSignIn(false);
    // ⚠ A FAILED WRITE DOES NOT FAIL THE SIGN-OUT: the shell still has to end the session on the
    // server and forget it, and says so again at the next launch.
    await this.save().catch((error: unknown) => this.logger.error(`Store the ended sign-in failed: ${String(error)}`));
    await told;
  }
  /**
   * The shell holds a saved sign-in; told at launch, before the first connect and before a screen opens.
   * It decides only for the state of an app from before `signedIn`: started without a network, that app
   * would otherwise hide the server's hosts and start the signed-out layouts. An ended sign-in stays ended.
   */
  async withSession(): Promise<void> {
    if (this.state.signedIn !== undefined || !this.state.accounts[this.state.selected]) return;
    this.state.signedIn = true;
    await this.save();
  }
  /** The shell holds no sign-in it could use (none saved, unreadable, no cookie): nobody signed out here. */
  async withoutSession(): Promise<void> {
    if (this.state.accounts[this.state.selected]) await this.signOut("server");
  }
  private async tellSignIn(signedIn: boolean): Promise<void> {
    try { if (this.session) await this.options.signInChanged?.(this.session, signedIn); }
    catch (error) { this.logger.error(`Tell the screens about the sign-in failed: ${String(error)}`); }
  }
  /** Ends the connection only. Stopping the app and a workspace switch do this, and stay signed in. */
  disconnect(): void {
    this.epoch += 1; this.connectionAbort.abort();
    this.stopped = true; this.cloudCookie = ""; this.workspaceLeft = false;
    this.identityCheckedAt = 0;
    clearInterval(this.timer); this.timer = undefined;
    clearTimeout(this.bridgeTimer); this.bridgeTimer = undefined;
    this.bridge?.close(); this.bridge = undefined;
    const socket = this.socket; this.socket = undefined; socket?.close();
  }
  private account(): AccountState {
    const account = this.state.accounts[this.state.selected];
    if (!account) throw new AppException("DESKTOP_NOT_CONNECTED", "No server connection", 409);
    return account;
  }
  /** Settings belong to the selected server, never to a synchronized local copy. */
  async serverSettingsRequest(session: AuthSession, method: string, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    this.requireProfile(session);
    const schema = SERVER_SETTINGS_ROUTES.get(`${method} ${path}`);
    if (schema === undefined) throw new AppException("DESKTOP_OPERATION_DENIED", "Unsupported server settings operation", 403);
    const payload = settingsBody(schema, body);
    if (this.stopped) throw new AppException("DESKTOP_NOT_CONNECTED", "Sign in to configure the server", 409);
    const epoch = this.epoch;
    const account = this.account();
    await this.checkSession();
    if (epoch !== this.epoch || this.stopped) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    const response = await fetch(`${account.url}/api${path}`, {
      method, headers: { cookie: this.cloudCookie, origin: account.url, "content-type": "application/json" },
      body: payload,
      signal: AbortSignal.any([signal, this.connectionAbort.signal, AbortSignal.timeout(15_000)]), redirect: "error",
    });
    if (epoch !== this.epoch || this.stopped) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    if (method === "GET" && path === "/hosts" && response.ok) return Response.json(hostsOfScope(await response.json(), account.scopeId), { status: response.status });
    return new Response(response.body, { status: response.status, headers: safeHeaders(response.headers) });
  }
  /**
   * The pictures the selected server's administrator set (docs/IDENTITY-ICONS.md): the list, and each picture.
   * While synchronization fails the server counts as away and is not asked, so a page opens at once with the
   * shipped icons.
   */
  async serverIcons(session: AuthSession, path: string, signal: AbortSignal): Promise<Response> {
    this.requireProfile(session);
    if (!isServerIconPath(path)) throw new AppException("DESKTOP_OPERATION_DENIED", "Unsupported server picture", 403);
    if (this.stopped) throw new AppException("DESKTOP_NOT_CONNECTED", "Sign in to use the server's pictures", 409);
    if (this.error) throw new AppException("DESKTOP_SERVER_UNAVAILABLE", "The server is temporarily unavailable", 503);
    const epoch = this.epoch;
    const account = this.account();
    let response: Response;
    try {
      response = await fetch(`${account.url}/api${path}`, {
        headers: { cookie: this.cloudCookie }, redirect: "error",
        signal: AbortSignal.any([signal, this.connectionAbort.signal, AbortSignal.timeout(this.options.iconTimeoutMs ?? ICON_TIMEOUT_MS)]),
      });
    } catch { throw new AppException("DESKTOP_SERVER_UNAVAILABLE", "The server is temporarily unavailable", 503); }
    if (epoch !== this.epoch || this.stopped) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    if (path === ICON_LIST_PATH || !response.ok) return new Response(response.body, { status: response.status, headers: safeHeaders(response.headers) });
    // The app's own address answers with this, so it is a picture whatever the server called it.
    return new Response(response.body, { headers: {
      "content-type": "image/png", "x-content-type-options": "nosniff",
      // The address holds the picture's id: a new picture has a new one.
      "cache-control": "private, max-age=31536000, immutable",
    } });
  }
  async cloudRequest(input: BridgeRequest, body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<Response> {
    if (this.stopped) throw new AppException("DESKTOP_SERVER_OFFLINE", "Sign in to use server hosts", 503);
    const account = this.account();
    const id = account.hostIds[input.hostKey];
    if (!id) throw new AppException("HOST_NOT_FOUND", "Unknown server host", 404);
    if (input.method === "WS") return terminalStream(`${account.url.replace(/^https/, "wss")}/terminal/ws?hostId=${encodeURIComponent(id)}`, this.cloudCookie, body ?? new ReadableStream({ start(c) { c.close(); } }), signal);
    const route = hostRoute(input.method, input.path);
    if (!route) throw new AppException("DESKTOP_OPERATION_DENIED", "Unsupported host operation", 403);
    if (input.method === "DELETE" && new URL(input.path, "http://localhost").pathname === `/hosts/${route.hostId}`) {
      const label = account.bases[input.hostKey]?.record.value?.label;
      // A host is synchronized metadata. Its original desktop need not be online
      // to remove it; commit the tombstone before dropping the local mirror.
      await this.sync(undefined, { removeHost: input.hostKey, signal, epoch: this.epoch });
      return Response.json({ id: route.hostId, label: typeof label === "string" ? label : "" });
    }
    const response = await fetch(`${account.url}/api${route.rewrite(id)}`, {
      method: input.method, headers: { ...input.headers, cookie: this.cloudCookie, origin: account.url },
      body: input.method === "GET" ? undefined : body, signal: AbortSignal.any([signal, this.connectionAbort.signal]), redirect: "error",
    });
    if (response.status === 401 || response.status === 403) await this.checkSession();
    return new Response(response.body, { status: response.status, headers: safeHeaders(response.headers) });
  }
  private async checkSession(): Promise<void> {
    const account = this.account();
    const epoch = this.epoch;
    const response = await fetch(`${account.url}/api/desktop/context`, { headers: { cookie: this.cloudCookie }, signal: AbortSignal.any([AbortSignal.timeout(10_000), this.connectionAbort.signal]), redirect: "error" });
    if (epoch !== this.epoch || this.stopped) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    if (response.status === 401 || response.status === 403) { await this.signOut("server"); throw new AppException("DESKTOP_SESSION_EXPIRED", "Sign in again", 401); }
    // A gateway 502/503 or rate limit during a rollout says nothing about the
    // session's validity. Keep the cookie and timer so the next poll can recover.
    if (!response.ok) throw new AppException("DESKTOP_SERVER_UNAVAILABLE", "The server is temporarily unavailable", 503);
    const context = contextSchema.parse(await response.json());
    if (context.userId !== account.userId) { await this.signOut("server"); throw new AppException("DESKTOP_SCOPE_CHANGED", "Reconnect after switching account", 409); }
    if (context.server && account.server && context.server !== account.server) { await this.signOut("server"); throw new AppException("DESKTOP_SCOPE_CHANGED", "Another server answers at this address", 409); }
    // ⚠ NOT A SIGN-OUT: the same person on the same server. Nothing more goes to either workspace from here,
    // and what is typed into an open terminal neither: they close now.
    if (context.scopeId !== account.scopeId) {
      this.disconnect(); this.workspaceLeft = true; this.state.left = this.state.selected;
      this.options.connectionLeft?.();
      await this.save().catch((error: unknown) => this.logger.error(`Store the workspace that was left failed: ${String(error)}`));
      throw new AppException("DESKTOP_SCOPE_CHANGED", "The server is in another workspace", 409);
    }
    noteServer(this.state.accounts, { origin: account.url, ...context });
    this.noteOrganizations(this.state.selected, context.organizations);
    // get-session also works with servers that predate profile information in the
    // desktop protocol. Never expose the synthetic local user's name or role.
    if (!this.cloudUser || Date.now() - this.identityCheckedAt > 30_000) {
      try {
        const identity = await fetch(`${account.url}/api/auth/get-session`, { headers: { cookie: this.cloudCookie }, signal: AbortSignal.any([AbortSignal.timeout(5_000), this.connectionAbort.signal]), redirect: "error" });
        if (epoch !== this.epoch || this.stopped) return;
        if (identity.status === 401 || identity.status === 403) { await this.signOut("server"); throw new AppException("DESKTOP_SESSION_EXPIRED", "Sign in again", 401); }
        if (identity.ok) {
          const parsed = z.object({ user: cloudUserSchema }).safeParse(await identity.json());
          if (epoch !== this.epoch || this.stopped) return;
          if (parsed.success) {
            if (parsed.data.user.id !== account.userId) { await this.signOut("server"); throw new AppException("DESKTOP_SCOPE_CHANGED", "Reconnect after switching account", 409); }
            this.cloudUser = { connection: this.state.selected, user: parsed.data.user }; this.identityCheckedAt = Date.now();
          } else this.cloudUser = null;
        }
      } catch (error) { if (this.stopped) throw error; /* A profile lookup outage does not erase a valid connection. */ }
    }
  }
  async sync(resolution?: { key: string; choice: "local" | "server" }, operation?: { removeHost: string; signal: AbortSignal; epoch: number }): Promise<void> {
    while (this.running) {
      if (resolution) throw new AppException("DESKTOP_SYNC_BUSY", "Synchronization is in progress", 409);
      if (operation) await this.idle(); else return;
    }
    operation?.signal.throwIfAborted();
    if (operation && (operation.epoch !== this.epoch || this.stopped || !this.session)) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
    if (this.stopped || !this.session) return;
    const epoch = this.epoch;
    this.running = true;
    const account = this.account();
    try {
      await this.checkSession();
      if (epoch !== this.epoch) {
        if (operation) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
        return;
      }
      const release = await this.service.lock.acquire(this.service.syncKeys(this.session));
      try {
        let workspaces = workspacesOf(this.state.accounts, this.state.selected);
        const records = await this.service.snapshot(this.session, workspaces);
        // ⚠ BEFORE ANYTHING IS READ AS DELETED. The sign-in may have ended while this waited for the
        // lock or read the rows, and what a signed-out desktop does not show is not gone.
        if (epoch !== this.epoch || this.stopped || this.state.signedIn !== true) {
          if (operation) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
          return;
        }
        const local = new Map(records.map(record => [record.key, record]));
        // The layouts are not in it: what the server has of them comes with the answer, and decides (`syncLayouts`).
        const changes: SyncChange[] = records.filter(record => record.kind !== "layout").map(record => ({ ...record, base: account.bases[record.key]?.hash ?? null }));
        // ⚠ FIELD BY FIELD: a base is the server's answer, whose `hash` is no part of a change, and the server refuses the whole call for it.
        for (const [key, base] of Object.entries(account.bases)) {
          if (!local.has(key) && !isLayout(key)) changes.push({ key, kind: base.record.kind, origin: base.record.origin, value: null, base: base.hash });
        }
        if (operation) {
          const change = changes.find(record => record.kind === "host" && record.key === operation.removeHost);
          if (!change || !account.hostIds[change.key]) throw new AppException("HOST_NOT_FOUND", "Unknown server host", 404);
          change.value = null;
        }
        if (resolution) {
          const conflict = account.conflicts.find(item => item.key === resolution.key);
          const change = changes.find(item => item.key === resolution.key);
          if (change && conflict) { account.history = [...(account.history ?? []), { at: new Date().toISOString(), conflict, choice: resolution.choice }].slice(-20); await this.save(); change.resolution = resolution.choice; change.resolutionBase = conflict.serverHash; }
        }
        const result = await this.exchange(account, changes, epoch, operation?.signal);
        if (!result) {
          if (operation) throw new AppException("DESKTOP_CONNECTION_CANCELLED", "Connection was cancelled", 409);
          return;
        }
        account.removed = removedHosts(account, result);
        account.formerIds = formerIds(account, result.hostIds);
        account.hostIds = result.hostIds;
        account.elsewhere = elsewhereSaid(result);
        workspaces = workspacesOf(this.state.accounts, this.state.selected);
        // What this computer says of itself and the server did not take stays as it is here, and is not for a person to settle.
        const kept = new Set(changes.filter(({ kind, origin, key }) => kind === "host" && origin === this.state.deviceId && result.refused?.includes(key)).map(({ key }) => key));
        this.notShared = [...kept].some(key => local.get(key)?.value && !result.records.some(record => record.key === key && record.value));
        let rows: ReadonlyMap<string, string> | undefined;
        for (const record of [...result.records].sort((a, b) => Number(b.kind === "host") - Number(a.kind === "host"))) {
          if (epoch !== this.epoch) return;
          // Taken out there by an administrator: with the right to add it again, the person is asked (a conflict).
          if (kept.has(record.key) && !record.value) delete account.bases[record.key];
          // Card settings the server has no host for stay here too, and those of a host this app does not have stay there.
          if (record.kind === "widgets" && (result.refused?.includes(record.key) || record.value && !(rows ??= await this.service.hostRows(this.session)).has(record.key.slice("widgets:".length)))) continue;
          if (record.kind === "layout" || kept.has(record.key) || result.conflicts.some(conflict => conflict.key === record.key)) continue;
          if (!local.has(record.key) || recordHash(local.get(record.key)?.value ?? null) !== recordHash(record.value)) await this.service.apply(this.session, record, workspaces);
          account.bases[record.key] = { hash: record.hash, record };
        }
        account.conflicts = result.conflicts.filter(conflict => !isLayout(conflict.key) && !kept.has(conflict.key));
        // A person waits for the host to go: an edited layout is the next period's.
        if (!await this.syncLayouts(account, local, result, workspaces, epoch, !operation)) return;
        this.lastSync = new Date().toISOString(); this.error = null;
        await this.save();
        // The one extra request of a sync period, and never the reason a sync fails.
        if (!operation && !resolution) await this.pullNotices(account, epoch).catch(() => undefined);
        if (operation && result.refused?.includes(operation.removeHost)) throw new AppException("DESKTOP_SYNC_FAILED", "Removing this host needs fleet administrator access on the server", 403);
        if (operation && (result.conflicts.some(conflict => conflict.key === operation.removeHost)
          || !result.records.some(record => record.kind === "host" && record.key === operation.removeHost && record.value === null))) {
          throw new AppException("DESKTOP_SYNC_FAILED", "The host changed on the server; resolve the synchronization conflict and retry", 409);
        }
      } finally { release(); }
    } catch (error) {
      // Another workspace is no failure to show: the shell connects to it in a moment.
      if (!this.workspaceLeft) this.error = error instanceof AppException ? error.code : "DESKTOP_SYNC_FAILED";
      throw error;
    } finally { this.running = false; for (const resolve of this.idleWaiters.splice(0)) resolve(); }
  }
  /** One request of a sync. Undefined when the connection ended meanwhile: its answer is nobody's any more. */
  private async exchange(account: AccountState, changes: SyncChange[], epoch: number, signal?: AbortSignal): Promise<SyncResult | undefined> {
    const response = await fetch(`${account.url}/api/desktop/sync`, {
      method: "POST", headers: { cookie: this.cloudCookie, origin: account.url, "content-type": "application/json" }, redirect: "error",
      body: JSON.stringify({ version: DESKTOP_PROTOCOL_VERSION, deviceId: this.state.deviceId, name: "PDMux Desktop", changes }), signal: AbortSignal.any([AbortSignal.timeout(30_000), this.connectionAbort.signal, ...(signal ? [signal] : [])]),
    });
    // A server of 0.34.0 refuses the whole call for one host change of a person who may not manage hosts there. Asked
    // again without them every time, so new rights are seen at the next sync.
    if (response.status === 403 && changes.some(change => change.kind === "host")
      && (await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null)?.error?.code === "FLEET_ADMIN_REQUIRED") {
      const rest = await this.exchange(account, changes.filter(({ kind, key }) => kind !== "host" && (kind !== "widgets" || key.slice("widgets:".length) in account.hostIds)), epoch, signal);
      const gone = new Set(rest?.records.filter(({ kind, value }) => kind === "host" && !value).map(({ key }) => key));
      return rest && { ...rest, refused: changes.filter(({ key, kind, base, value }) => kind === "host" && (base !== recordHash(value) || gone.has(key))).map(({ key }) => key) };
    }
    if (!response.ok) throw new AppException("DESKTOP_SYNC_FAILED", "Synchronization failed", response.status);
    const result = await response.json() as SyncResult;
    if (epoch !== this.epoch) return undefined;
    if (result.version !== DESKTOP_PROTOCOL_VERSION || result.userId !== account.userId || result.scopeId !== account.scopeId || !Array.isArray(result.records)) throw new Error("Invalid sync response");
    return result;
  }
  /** The first synchronization of this computer got as far as the layouts. */
  private started(): void { delete this.state.layoutStart; delete this.state.signedOutFrom; }
  /**
   * The layouts of a sync. The server's are in its answer; `decideLayout` holds them against what both sides had
   * after the last sync, and only a layout changed here is sent, as the answer to the very value the server has.
   * When that moved meanwhile the server says so, nothing is taken for done, and the next period does it again.
   * False when the connection ended meanwhile.
   */
  private async syncLayouts(account: AccountState, local: Map<string, SyncRecord>, result: SyncResult, workspaces: Workspaces, epoch: number, send: boolean): Promise<boolean> {
    const session = this.session!;
    const synced = (this.state.layoutSets ??= {})[account.person] ??= {};
    const pending = (this.state.layoutPending ??= {})[account.person] ??= {};
    const keys = hostKeys(this.state.accounts, account);
    const { [this.state.selected]: _here, ...others } = this.state.accounts;
    const keysElsewhere = hostKeys(others, account);
    const rows = await this.service.hostRows(session);
    // The same, and by its key a host that has a row here, whatever the server calls it.
    const storedKeys = new Map([...keysElsewhere, ...[...keys].filter(([, key]) => rows.has(key))]);
    // A host that has a row here is named by it, not by the one of another workspace or of the server's old address:
    // the screens would say of such a pane that its host is in another workspace. Nor by an id of the server.
    const namesAnotherRow = (layout: SyncRecord["value"] | undefined): boolean =>
      [...layoutHostIds(layout?.payload)].some((id) => { const key = keys.get(id); return key !== undefined && rows.has(key); });
    // This computer, where it is no host of this workspace: a pane of it goes out as the host it is in another one, and
    // where it is none, by its key. ⚠ NEVER BY THE ID OF A HOST THAT WAS REMOVED: every screen drops the panes of it.
    const own = (key: string): boolean => key.startsWith(`host:${this.state.deviceId}:`) && !result.records.some(record => record.key === key && record.value);
    const ownElsewhere = new Map(Object.values(others).filter(other => other.person === account.person)
      .flatMap(other => Object.entries(other.hostIds).filter(([key, id]) => own(key) && !(other.removed ?? []).includes(id))));
    for (const [id, key] of keys) if (own(key) && id !== ownElsewhere.get(key)) ownElsewhere.set(id, ownElsewhere.get(key) ?? key);
    const theirs = new Map(result.records.flatMap(record => (record.kind === "layout" ? [[record.key, record] as const] : [])));
    const take = async (record: SyncRecord & { hash: string }): Promise<void> => {
      const value = commonForm(record.value, keys);
      // ⚠ NOT BY `keys`: a pane of a host that has no row here is stored as the server names it now.
      const stored = (layout: SyncRecord["value"] | undefined): string => recordHash(commonForm(layout ?? null, storedKeys));
      if (stored(record.value) !== stored(local.get(record.key)?.value) || namesAnotherRow(local.get(record.key)?.value)) await this.service.apply(session, record, workspaces);
      account.bases[record.key] = { hash: record.hash, record };
      delete pending[record.key];
      if (value) synced[record.key] = value; else delete synced[record.key];
    };
    // ⚠ THE FIRST SIGN-IN OF THIS COMPUTER: what it had is no edit of the account's layouts. They stay as they are on the
    // server, and this computer's become the signed-out ones. Only an account without a pane gets them.
    const starting = this.state.layoutStart === account.person;
    const replaced = starting && [...theirs.values()].some(({ value }) => value !== null && hasPanes(value));
    if (starting) await this.service.pdmux.prefs.startSignedOut(session.user.id);
    if (replaced) {
      // Everything is in the signed-out ones now. ⚠ FROM HERE ON WHAT IS HERE IS WHAT BOTH SIDES HAD, SO THE SERVER'S
      // TAKE ITS PLACE, and it is stored before the first one does: a sync that ends halfway and starts over would
      // take the server's layouts for this computer's own.
      for (const [key, record] of [...local]) {
        if (!isLayout(key) || !record.value) continue;
        if (epoch !== this.epoch) return false;
        if (theirs.has(key)) { synced[key] = commonForm(record.value, keys)!; continue; }
        await this.service.apply(session, { key, kind: "layout", origin: "personal", value: null }, workspaces);
        local.delete(key);
      }
      this.started();
      await this.save();
    }
    const edits: SyncChange[] = [];
    // A deletion first: the person may have made room for the layout that comes next.
    const all = [...new Set([...local.keys(), ...Object.keys(synced), ...theirs.keys()])].filter(isLayout)
      .sort((a, b) => Number(!!theirs.get(a)?.value) - Number(!!theirs.get(b)?.value));
    for (const key of all) {
      if (epoch !== this.epoch) return false;
      const mine = local.get(key)?.value ?? null, record = theirs.get(key);
      const ours = commonForm(mine, keys), theirsNow = commonForm(record?.value ?? null, keys);
      // The server has the edit whose answer was lost: only what changed here since is a new one.
      const arrived = pending[key] && (hasLanded(record?.value, pending[key].edit) || recordHash(theirsNow) === recordHash(commonForm(pending[key].sent, keys)));
      // ⚠ NOTED BEFORE ANOTHER EDIT TAKES ITS PLACE in `pending`: when that one is lost as well, the first is known from
      // nowhere else, and it would be read as made again here, or its panes as closed on the web.
      if (arrived) synced[key] = pending[key]!.mine;
      const base = commonForm(synced[key] ?? null, keys) ?? undefined;
      const decision = decideLayout({ base, mine: ours, theirs: theirsNow, deleted: record !== undefined });
      if (decision.take === "wait") continue;
      if (decision.take === "same" || decision.take === "theirs") {
        if (record) await take(record); else { delete synced[key]; delete pending[key]; }
        continue;
      }
      const value = decision.take === "merged" ? namedAs(decision.value, [record?.value, mine], keys) : mine;
      // ⚠ STORED HERE BEFORE IT IS SENT: a pane can get another id in it, and when the answer is lost the next merge has
      // to find it under that one. What the server has now is in it, so that is what both sides had from here on, and
      // not a moment earlier: a base with panes that are not here yet reads as panes closed here.
      if (decision.take === "merged") {
        const merged: SyncRecord = { key, kind: "layout", origin: "personal", value };
        await this.service.apply(session, merged, workspaces);
        local.set(key, merged);
        if (theirsNow) synced[key] = theirsNow;
        delete pending[key];
      }
      // As it leaves: what the server answers with is compared to this.
      const outgoing = mapHostIds(value, ownElsewhere) as SyncRecord["value"];
      const sent = commonForm(outgoing, keys);
      const edit: SyncChange = { key, kind: "layout", origin: "personal", value: outgoing, base: null, resolution: "local", resolutionBase: recordHash(record?.value ?? null) };
      const now = commonForm(value, keys);
      if (send && sent && now) pending[key] = { sent, mine: now, edit: editName(edit) }; else if (send) delete pending[key];
      edits.push(edit);
    }
    if (starting) this.started();
    if (!send || edits.length === 0) return true;
    await this.save();
    edits.sort((a, b) => Number(a.value !== null) - Number(b.value !== null));
    const answer = await this.exchange(account, edits, epoch);
    if (!answer) return false;
    for (const { key } of edits) {
      if (epoch !== this.epoch) return false;
      if (answer.conflicts.some(conflict => conflict.key === key)) continue;
      const record = answer.records.find(item => item.key === key);
      if (record) await take(record); else { delete synced[key]; delete pending[key]; }
    }
    account.elsewhere = elsewhereSaid(answer);
    return true;
  }
  /**
   * Reads the server's personal feed after the last cursor and hands new items to the local
   * feed. A server without the feed (older than the desktop) answers 404: the desktop stops
   * asking until it connects again, and shows its local hosts' notices only.
   */
  private async pullNotices(account: AccountState, epoch: number): Promise<void> {
    if (!this.noticesSupported || !this.session) return;
    const after = this.noticeCursor ? `?after=${encodeURIComponent(this.noticeCursor)}` : "";
    const response = await fetch(`${account.url}/api/notifications${after}`, {
      headers: { cookie: this.cloudCookie, origin: account.url }, redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(10_000), this.connectionAbort.signal]),
    });
    if (epoch !== this.epoch || this.stopped) return;
    if (response.status === 404) { this.noticesSupported = false; return; }
    if (!response.ok) return;
    const page = serverNoticePageSchema.safeParse(await response.json());
    if (!page.success || epoch !== this.epoch || this.stopped) return;
    const first = this.noticeCursor === null;
    this.noticeCursor = page.data.cursor;
    // The first read only learns where now is; an item in it would be a replay.
    if (first) return;
    const { items, withdrawn = [] } = page.data;
    if (items.length + withdrawn.length > 0) await this.options.serverNotices?.(this.session, items, account.hostIds, withdrawn, () => epoch === this.epoch && !this.stopped);
  }
  private openBridge(): void {
    if (this.stopped || (this.socket && this.socket.readyState !== WebSocket.CLOSED)) return;
    const account = this.account();
    const url = `${account.url.replace(/^https/, "wss")}${DESKTOP_BRIDGE_PATH}?deviceId=${encodeURIComponent(this.state.deviceId)}&version=${DESKTOP_PROTOCOL_VERSION}`;
    let socket: WebSocket;
    try {
      socket = this.options.createSocket?.(url, { cookie: this.cloudCookie, origin: account.url }) ?? new AuthenticatedWebSocket(url, { headers: { cookie: this.cloudCookie, origin: account.url } });
    } catch { this.error = "DESKTOP_BRIDGE_UNAVAILABLE"; return; }
    this.socket = socket;
    const bridge = new DesktopBridge(data => {
      if (socket.bufferedAmount > 1024 * 1024) { socket.close(1008, "slow peer"); throw new Error("Bridge buffer exceeded"); }
      socket.send(data);
    }, (input, body, signal) => this.localRequest(input, body, signal), () => socket.close(1008));
    this.bridge = bridge;
    const release = (): void => {
      bridge.close();
      if (this.socket !== socket) return;
      clearTimeout(this.bridgeTimer); this.bridgeTimer = undefined;
      this.socket = undefined; this.bridge = undefined;
    };
    const failed = (): void => {
      if (this.socket === socket) this.error = "DESKTOP_BRIDGE_UNAVAILABLE";
      release(); socket.close();
    };
    this.bridgeTimer = setTimeout(failed, this.options.bridgeTimeoutMs ?? 15_000);
    socket.addEventListener("open", () => {
      if (this.socket !== socket || this.stopped) { socket.close(); return; }
      clearTimeout(this.bridgeTimer); this.bridgeTimer = undefined;
    });
    socket.addEventListener("message", event => bridge.receive(event.data));
    socket.addEventListener("error", failed);
    socket.addEventListener("close", release);
  }
  private async localRequest(input: BridgeRequest, body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Response> {
    if (this.stopped || !this.session) throw new AppException("DESKTOP_OFFLINE", "Desktop disconnected", 503);
    const binding = (await this.service.bindings(this.session)).find(row => row.key === input.hostKey && row.origin === this.state.deviceId);
    if (!binding?.hostId || !binding.value) throw new AppException("HOST_NOT_FOUND", "Unknown local host", 404);
    const origin = process.env.BETTER_AUTH_URL;
    if (!origin || new URL(origin).hostname !== "127.0.0.1") throw new Error("Missing local API");
    if (input.method === "WS") return terminalStream(`${origin.replace(/^http/, "ws")}/terminal/ws?hostId=${binding.hostId}`, this.localCookie, body, signal);
    const route = hostRoute(input.method, input.path);
    if (!route) throw new AppException("DESKTOP_OPERATION_DENIED", "Unsupported host operation", 403);
    const response = await fetch(`${origin}${route.rewrite(binding.hostId)}`, {
      method: input.method, headers: { ...input.headers, cookie: this.localCookie, origin: process.env.CORS_ORIGIN ?? origin },
      body: input.method === "GET" ? undefined : body, signal, redirect: "error",
    });
    // Strip local cookies, redirects and all response metadata unrelated to host data.
    return new Response(response.body, { status: response.status, headers: safeHeaders(response.headers) });
  }
}
