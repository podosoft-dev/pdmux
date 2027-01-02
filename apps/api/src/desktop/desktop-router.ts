import type { BridgeRequest } from "@pdmux/desktop-protocol";
import { AppException } from "../common/app-exception";
import type { AuthSession } from "../auth/auth.service";
import { getAuth } from "../auth/auth-provider";
import { assertCanManageFleet, assertCanOperateFleet, resolveScopeId } from "../fleet/session-scope";
import { requireFileAccess } from "../auth/key-surface";
import { DesktopBridge, safeHeaders } from "./bridge";
import { ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON, refusesAccess, terminalAccess } from "../terminal/terminal-access";
import type { DesktopClient } from "./desktop-client";
import type { DesktopLinks, DesktopLinkState } from "./desktop-links";
import type { DesktopService } from "./desktop.service";
import type { DesktopRecord } from "./desktop-record.entity";
import { hostRoute, metadataWrite } from "./host-route";
import type { LayoutSet } from "../prefs/prefs.service";
import { layoutRowsOf } from "./signed-out";
import { hostPathsFor, hostViewForBrowser, type HostPathsShown } from "../hosts/host-view";

interface Peer { bridge: DesktopBridge; close: () => void }
export interface TerminalSocket { send(data: string): unknown; close(code?: number, reason?: string): void }
interface TerminalChannel { controller: ReadableStreamDefaultController<Uint8Array>; abort: AbortController; queued: number }

async function isMember(userId: string, organizationId: string): Promise<boolean> {
  const context = await getAuth().$context;
  return (await context.adapter.findOne({ model: "member", where: [{ field: "organizationId", value: organizationId }, { field: "userId", value: userId }] })) !== null;
}

export async function requireCurrentScope(session: AuthSession): Promise<void> {
  const org = session.session.activeOrganizationId;
  if (typeof org !== "string" || !org) return;
  if (!(await isMember(session.user.id, org))) throw new AppException("DESKTOP_SCOPE_REVOKED", "Workspace access was revoked", 403);
}

/** How long a host list waits for the server or the desktops that own its hosts. */
const VIEW_TIMEOUT_MS = 5_000;
/** Hosts of one list asked at the same time: a bridge has MAX_CHANNELS for everything, open terminals included. */
const VIEWS_AT_ONCE = 8;

/** Equal before and after a read, nothing changed in between: `turn` moves when a connection starts or ends. */
export interface ShownFrom { layoutSet: LayoutSet; connection: string; turn: number }
export function sameShown(a: ShownFrom, b: ShownFrom): boolean {
  return a.turn === b.turn && a.connection === b.connection && a.layoutSet === b.layoutSet;
}

export class DesktopRouter {
  private readonly peers = new Map<string, Peer>();
  private readonly releases = new WeakMap<Request, () => void>();
  private readonly terminals = new Map<TerminalSocket, TerminalChannel>();
  constructor(readonly service: DesktopService, readonly client: DesktopClient | null, readonly links: DesktopLinks | null = null,
    private readonly viewTimeoutMs = VIEW_TIMEOUT_MS) {}
  peerKey(session: AuthSession, deviceId: string): string { return `${session.user.id}:${resolveScopeId(session)}:${deviceId}`; }
  register(session: AuthSession, deviceId: string, peer: Peer): () => void {
    const key = this.peerKey(session, deviceId);
    this.peers.get(key)?.close(); this.peers.set(key, peer);
    return () => { if (this.peers.get(key) === peer) this.peers.delete(key); peer.bridge.close(); };
  }
  async forward(request: Request, parsedBody?: unknown): Promise<Response | undefined> {
    const url = new URL(request.url);
    const route = hostRoute(request.method, `${url.pathname}${url.search}`);
    // A fleet manager's own control over a shared row's link, answered on this server.
    if (/^\/hosts\/[0-9a-f-]{36}\/desktop-link$/i.test(url.pathname)) return undefined;
    const hostId = /^\/(?:hosts|terminal)\/([0-9a-f-]{36})(?:\/|$)/i.exec(url.pathname)?.[1];
    const session = hostId || route || metadataWrite(request.method, url.pathname) ? await this.service.pdmux.auth.requireSession(request) : null;
    if (!session) return undefined;
    if (hostId && /^\/hosts\/[0-9a-f-]{36}\/(?:files(?:\/(?:content|download|resolve))?|file-transfers(?:\/.*)?|repos\/[^/]+\/(?:working-diff|commits\/[^/]+\/(?:detail|blob)))$/i.test(url.pathname)) requireFileAccess(session);
    const binding = hostId ? await this.service.binding(session, hostId) : undefined;
    if (binding && await this.signedOutOf(session, binding)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    // Server mirrors can be removed from the fleet even when their desktop is
    // offline. The next sync carries the tombstone back to the original owner.
    const removeMirror = binding && binding.origin !== this.service.origin && !this.client && request.method === "DELETE" && url.pathname === `/hosts/${hostId}`;
    if (removeMirror) await requireCurrentScope(session);
    if (binding && binding.origin !== this.service.origin && !removeMirror) {
      if (!route) throw new AppException("DESKTOP_OPERATION_DENIED", "Manage host credentials on its original backend", 403);
      await this.service.pdmux.hosts.get(resolveScopeId(session), route.hostId);
      await requireCurrentScope(session);
      // The desktop app ships this computer's agent and its link; the server never asks it to update.
      if (/\/agent\/update$/.test(url.pathname)) throw new AppException("AGENT_UPDATE_DESKTOP_MANAGED", "The desktop app updates this computer's agent", 409);
      const write = metadataWrite(request.method, url.pathname);
      // The same two judgements as the routes of a host without a desktop: its details, and the rest.
      if (write && request.method === "PATCH" && url.pathname === `/hosts/${hostId}`) assertCanOperateFleet(session);
      else if (write) assertCanManageFleet(session);
      // With its own agent connected, the row is a host like any other for everything but its
      // settings, which stay the desktop's: terminals, sessions, metrics, Git and files go the usual way.
      if (!write && this.direct(binding)) {
        if (request.method === "GET" && url.pathname === `/hosts/${hostId}`) {
          const native = await this.service.pdmux.hosts.getView(resolveScopeId(session), hostId!);
          return Response.json((await this.views(session, [native]))[0], { headers: { "cache-control": "no-store" } });
        }
        return undefined;
      }
      let response: Response;
      const headers = safeHeaders(request.headers); delete headers["content-length"];
      const body = request.bodyUsed && parsedBody !== undefined ? new Blob([JSON.stringify(parsedBody)]).stream() : request.body;
      try { response = await this.request(session, binding, { hostKey: binding.key, method: request.method as BridgeRequest["method"], path: `${url.pathname}${url.search}`, headers }, body, request.signal); }
      catch (error) {
        if (request.method === "GET" && url.pathname === `/hosts/${hostId}`) {
          const native = await this.service.pdmux.hosts.getView(resolveScopeId(session), hostId!);
          return Response.json((await this.views(session, [native]))[0]);
        }
        throw error;
      }
      return this.translateResponse(response, binding, url.pathname, hostPathsFor(session));
    }
    // Do not expose stale cached rows belonging to a different account.
    if (route && !binding && await this.service.hasForeignBinding(route.hostId)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (metadataWrite(request.method, url.pathname)) this.releases.set(request, await this.service.lock.acquire(this.service.writeKeys(session, url.pathname)));
    return undefined;
  }
  release(request: Request): void { this.releases.get(request)?.(); this.releases.delete(request); }

  private async translateResponse(response: Response, binding: DesktopRecord, path: string, paths: HostPathsShown): Promise<Response> {
    if (/\/files\/(?:content|download)$|\/file-transfers\/[^/]+\/download$/.test(path)) return response;
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return response;
    const value: unknown = await response.json();
    const sourceId = this.client ? this.clientHostId(binding.key) : binding.key.slice(binding.key.lastIndexOf(":") + 1);
    const replace = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(replace);
      if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, (key === "id" || key === "hostId") && entry === sourceId ? binding.hostId : replace(entry)]));
      return item;
    };
    const translated = replace(value);
    const link = path === `/hosts/${binding.hostId}` ? await this.linkField(binding.hostId) : {};
    const result = path === `/hosts/${binding.hostId}` && translated && typeof translated === "object" ? (this.client
      ? { ...translated, origin: { kind: "server", readOnly: false } }
      : { ...translated, ...desktopManagedVersion(translated), origin: { kind: "desktop", readOnly: false, deviceId: binding.origin, direct: false, ...link } }) : translated;
    return Response.json(path === `/hosts/${binding.hostId}` ? hostViewForBrowser(result, paths) : result, { status: response.status, headers: { "cache-control": "no-store" } });
  }
  /** A server's host on a desktop that is signed out of it, or was moved out of its workspace: kept, and not there for anybody who asks. */
  private async signedOutOf(session: AuthSession, binding: DesktopRecord): Promise<boolean> {
    if (!this.client) return false;
    const { connection, deviceId } = await this.client.access(session.user.id);
    return !connection && binding.origin !== deviceId;
  }
  /** What the hosts shown now belong to, for `GET /hosts`; null on a server, which has one set of everything. */
  async shownFrom(session: AuthSession): Promise<ShownFrom | null> {
    if (!this.client) return null;
    const access = await this.client.access(session.user.id);
    return { layoutSet: layoutRowsOf(session.user.id, access).set, connection: access.connection, turn: access.turn };
  }
  private clientHostId(key: string): string | undefined { return this.client?.hostId(key); }
  /** `origin.link` on the server: whether the row can be, is, or may not be linked. */
  private async linkField(hostId: string | null): Promise<{ link?: DesktopLinkState }> {
    if (!this.links || !hostId) return {};
    return { link: (await this.links.states([hostId])).get(hostId) ?? "none" };
  }
  /** The row's own agent (the desktop's server link) is connected to this server. */
  private direct(binding: DesktopRecord): boolean {
    return !this.client && binding.hostId !== null && this.service.pdmux.agentRegistry.isConnected(binding.hostId);
  }
  /** The desktop that shares the row is running and connected, so its settings can be written. */
  private bridged(session: AuthSession, binding: DesktopRecord): boolean {
    return this.peers.has(`${binding.userId}:${resolveScopeId(session)}:${binding.origin}`);
  }
  async request(session: AuthSession, binding: DesktopRecord, input: BridgeRequest, body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<Response> {
    if (!binding.value || !binding.hostId) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (this.client) { this.client.requireProfile(session); return this.client.cloudRequest(input, body, signal); }
    const peer = this.peers.get(`${binding.userId}:${resolveScopeId(session)}:${binding.origin}`);
    if (!peer) throw new AppException("DESKTOP_OFFLINE", "The desktop must be running and signed in", 503);
    return peer.bridge.request(input, body, signal);
  }
  async views(session: AuthSession, hosts: Awaited<ReturnType<DesktopService["pdmux"]["hosts"]["list"]>>): Promise<object[]> {
    const rows = await this.service.bindings(session);
    const links = this.links ? await this.links.states(hosts.map(host => host.id)) : null;
    const linkOf = (id: string) => links ? { link: links.get(id) ?? "none" } : {};
    // ⚠ ASKED SEVERAL AT ONCE, WITH ONE DEADLINE FOR THE LIST. One after another, a server that takes the
    // requests and never answers them held every page for the whole wait once per host.
    const deadline = AbortSignal.timeout(this.viewTimeoutMs);
    const viewOf = async (host: (typeof hosts)[number]): Promise<object | null> => {
      const binding = rows.find(row => row.hostId === host.id && row.kind === "host");
      if (!binding) return await this.service.hasForeignBinding(host.id) ? null : host;
      if (await this.signedOutOf(session, binding)) return null;
      if (binding.origin === this.service.origin) return { ...host, origin: { kind: "local", readOnly: false } };
      if (this.direct(binding)) {
        // Live state from the row its own agent reports to; what the desktop names it, from the sync.
        return { ...host, ...syncedMetadata(binding.value), ...desktopManagedVersion(host), id: host.id,
          origin: { kind: this.client ? "server" : "desktop", readOnly: !this.bridged(session, binding), deviceId: binding.origin, direct: true, ...linkOf(host.id) } };
      }
      let view = binding.cachedView ?? { ...host, ...binding.value, services: host.services };
      let connected = false;
      try {
        const response = await this.request(session, binding, { hostKey: binding.key, method: "GET", path: `/hosts/${host.id}`, headers: {} }, null, deadline);
        if (response.ok) { view = await response.json() as Record<string, unknown>; connected = true; await this.service.cacheView(binding, view); }
      } catch { /* Cached metadata remains usable while the original owner is offline. */ }
      // The sign-in may have ended while the server was asked: its last state is not shown then.
      if (await this.signedOutOf(session, binding)) return null;
      return { ...desktopHostView(view, connected), ...desktopManagedVersion(view), id: host.id,
        origin: { kind: this.client ? "server" : "desktop", readOnly: !connected, deviceId: binding.origin, direct: false, ...linkOf(host.id) } };
    };
    const found: Array<object | null> = [];
    let next = 0;
    const take = async (): Promise<void> => {
      for (let at = next++; at < hosts.length; at = next++) found[at] = await viewOf(hosts[at]!);
    };
    await Promise.all(Array.from({ length: Math.min(VIEWS_AT_ONCE, hosts.length) }, take));
    const output = found.filter((view) => view !== null);
    // The single-host answers above call this too, and a cached or bridged view may come from
    // a desktop that sends the whole ask.
    const paths = hostPathsFor(session);
    return output.map((view) => hostViewForBrowser(view, paths));
  }
  async terminalBinding(request: Request): Promise<{ session: AuthSession; binding: DesktopRecord; request: Request } | null> {
    const session = await this.service.pdmux.auth.requireSession(request);
    await requireCurrentScope(session);
    const id = new URL(request.url).searchParams.get("hostId") ?? "";
    const binding = await this.service.binding(session, id);
    if (binding && await this.signedOutOf(session, binding)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (binding && binding.origin !== this.service.origin) return this.direct(binding) ? null : { session, binding, request };
    if (!binding && await this.service.hasForeignBinding(id)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    return null;
  }
  openTerminal(socket: TerminalSocket, target: { session: AuthSession; binding: DesktopRecord; request: Request }, checkEveryMs = 5_000): void {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, pull: () => { const channel = this.terminals.get(socket); if (channel) channel.queued = 0; } });
    const abort = new AbortController();
    const scopeId = resolveScopeId(target.session);
    const end = (code: number, reason: string): void => { this.closeTerminal(socket); socket.close(code, reason); };
    const check = async (): Promise<void> => {
      const now: { session: AuthSession | null } = { session: null };
      const access = await terminalAccess({ userId: target.session.user.id, scopeId }, async () => {
        now.session = await this.service.pdmux.auth.requireSession(new Request(target.request.url, { headers: target.request.headers }));
        return now.session;
      }, isMember);
      if (access === "ended") return end(ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON);
      // The database or the session lookup did not answer: the next check asks again.
      if (access === "unknown" || !now.session) return;
      // Still theirs, but not from here now: another workspace is open, or the host is off or gone.
      // The browser keeps trying, as for any other close.
      const usable = resolveScopeId(now.session) === scopeId && (await this.service.pdmux.hosts.get(scopeId, target.binding.hostId!).then(
        (host) => host.enabled,
        (error: unknown) => !refusesAccess(error),
      ));
      if (!usable) end(1008, "permission revoked");
    };
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return; checking = true;
      void check().finally(() => { checking = false; });
    }, checkEveryMs);
    abort.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    this.terminals.set(socket, { controller, abort, queued: 0 });
    void this.request(target.session, target.binding, { hostKey: target.binding.key, method: "WS", path: "/terminal/ws", headers: {} }, stream, abort.signal).then(async response => {
      if (!response.ok || !response.body) throw new Error("Terminal unavailable");
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = "";
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          pending += decoder.decode(chunk.value, { stream: true });
          if (pending.length > 1024 * 1024) throw new Error("Terminal frame exceeded");
          let newline: number;
          while ((newline = pending.indexOf("\n")) >= 0) {
            if (socket.send(pending.slice(0, newline)) === -1) throw new Error("Terminal consumer is too slow");
            pending = pending.slice(newline + 1);
          }
        }
      } finally { await reader.cancel(); reader.releaseLock(); }
    }).catch(() => socket.close(1011, "desktop unavailable")).finally(() => { this.closeTerminal(socket); socket.close(1000); });
  }
  terminalMessage(socket: TerminalSocket, value: unknown): boolean {
    const channel = this.terminals.get(socket); if (!channel) return false;
    const data = new TextEncoder().encode(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
    channel.queued += data.byteLength;
    if (channel.queued > 1024 * 1024) { this.closeTerminal(socket); socket.close(1008); }
    else channel.controller.enqueue(data);
    return true;
  }
  closeTerminal(socket: TerminalSocket): void {
    const channel = this.terminals.get(socket); if (!channel) return;
    this.terminals.delete(socket); channel.abort.abort(); try { channel.controller.close(); } catch { /* Closed by peer. */ }
  }
  /**
   * The server sign-in ended: every terminal this desktop relays is the server's, and its stream
   * would otherwise go on with the old sign-in. 1008, not `ACCESS_ENDED_CLOSE`: a pane that is still
   * there after signing in again connects by itself.
   */
  closeServerTerminals(): void {
    if (this.client) for (const socket of [...this.terminals.keys()]) { this.closeTerminal(socket); socket.close(1008, "signed out"); }
  }
  close(): void { this.client?.disconnect(); for (const peer of this.peers.values()) peer.close(); this.peers.clear(); for (const socket of this.terminals.keys()) { this.closeTerminal(socket); socket.close(1001); } }
}

/**
 * A host relayed by another device is only as current as that device. While the device is
 * unreachable the cached view is the last thing it said — including `online: true` from
 * whenever it was last open — so it must not be shown as online or as live metrics.
 */
export function desktopHostView(view: Record<string, unknown>, connected: boolean): Record<string, unknown> {
  return { ...view, online: connected && view.online === true, connected: connected && view.connected === true };
}

/** What a desktop names its host: the synced metadata a view shows over the placeholder row's own. */
export function syncedMetadata(value: Record<string, unknown> | null): Record<string, unknown> {
  if (!value) return {};
  const picked: Record<string, unknown> = {};
  for (const key of ["label", "address", "description", "tags"] as const) if (key in value) picked[key] = value[key];
  return picked;
}

/**
 * A desktop-shared host's agent comes with the desktop app, which updates it (and its link) itself.
 * The server never offers an update for it and never counts it as outdated: its version is the one
 * its desktop ships.
 */
export function desktopManagedVersion(view: { agentVersion?: unknown }): { agentVersionState: "current"; latestAgentVersion: string | null } {
  return { agentVersionState: "current", latestAgentVersion: typeof view.agentVersion === "string" ? view.agentVersion : null };
}
