import { join } from "node:path";
import { expect, spyOn } from "bun:test";
import { Elysia } from "elysia";
import { FindOperator, type DataSource, type ObjectLiteral, type Repository } from "typeorm";
import { getAuth } from "../../auth/auth-provider";
import type { AuthSession } from "../../auth/auth.service";
import { AppException } from "../../common/app-exception";
import { ACCESS_POLICY, ServiceRegistry, type AppContext } from "../../core/services";
import { Shutdown } from "../../core/shutdown";
import { createAppDataSource, createDataSourceOptions } from "../../database/app-data-source";
import { FleetSetting } from "../../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../../fleet/fleet-settings.service";
import { canManageFleet, resolveScopeId } from "../../fleet/session-scope";
import { HostGitRoot } from "../../hosts/host-git-root.entity";
import { HostGitRootsService } from "../../hosts/host-git-roots.service";
import { HostService } from "../../hosts/host-service.entity";
import { HostServicesService } from "../../hosts/host-services.service";
import { Host } from "../../hosts/host.entity";
import { HostsService } from "../../hosts/hosts.service";
import { PersonalFeed } from "../../notifications/personal-feed";
import { pdmuxHttpPlugin } from "../../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../../pdmux/pdmux.services";
import { PrefsService, type LayoutChange, type LayoutSet, type LayoutView, type PrefsView } from "../../prefs/prefs.service";
import { LayoutHosts, UUID } from "../../prefs/layout-hosts";
import { SHARES } from "../../shares/shares.http";
import { UserHostPref } from "../../prefs/user-host-pref.entity";
import { UserLayout } from "../../prefs/user-layout.entity";
import { fakeAgentReleases } from "../../testing/fake-agent-releases";
import { DesktopClient } from "../desktop-client";
import { DesktopConnection } from "../desktop-connection.entity";
import { DesktopRecord } from "../desktop-record.entity";
import { DESKTOP, desktopModule } from "../desktop.module";
import type { DesktopRouter } from "../desktop-router";
import { initializeDesktopRuntime } from "../local-auth";

/**
 * A desktop and its server, each the real module over its own SQLite file in memory. Only the
 * transport between them is replaced: `fetch` hands the desktop's requests to the server's own
 * routes, or answers as a server that ended the sign-in, is being deployed, or cannot be reached.
 */
export const SERVER = "https://server.example.test";
export const COOKIE = "session=cloud";
const CAPABILITY = "c".repeat(43);
const RUNTIME = { PDMUX_DESKTOP_RUNTIME: "1", DATABASE_PROVIDER: "sqlite", HOST: "127.0.0.1" } as const;

export type ServerMood = "up" | 401 | 403 | 503 | "unreachable";

export async function database(): Promise<DataSource> {
  const source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  askOnlyIds(source.getRepository(DesktopRecord), "hostId");
  askOnlyIds(source.getRepository(Host), "id");
  return source;
}

/** ⚠ PostgreSQL refuses a whole query for one value of a `uuid` column that is none; SQLite finds nothing. */
function askOnlyIds<Row extends ObjectLiteral>(rows: Repository<Row>, column: string): void {
  const find = rows.find.bind(rows);
  rows.find = (options) => {
    for (const where of [options?.where ?? []].flat() as Array<Record<string, unknown>>) {
      const asked = where[column] instanceof FindOperator ? where[column].value as unknown : where[column];
      for (const id of [asked ?? []].flat()) if (!UUID.test(String(id))) throw new Error(`invalid input syntax for type uuid: "${String(id)}"`);
    }
    return find(options);
  };
}

export interface Side {
  router: DesktopRouter;
  app: { handle(request: Request): Promise<Response> };
  /** The product's own host routes, as a web page calls them. */
  web: { handle(request: Request): Promise<Response> };
  hosts: HostsService;
  prefs: PrefsService;
  feed: PersonalFeed;
  announced: LayoutChange[];
  session: AuthSession;
  scope: string;
}

/** One API process over `source`; `desktop` is decided by the environment, as in the product. */
function side(source: DataSource, userId: string, cookie: string | null, layoutHosts?: LayoutHosts): Side {
  const announced: LayoutChange[] = [];
  const hosts = new HostsService(source.getRepository(Host), source.getRepository(HostService), source.getRepository(HostGitRoot),
    new FleetSettingsService(source.getRepository(FleetSetting)), fakeAgentReleases(), source);
  const prefs = new PrefsService(source.getRepository(UserLayout), source.getRepository(UserHostPref), hosts, { publishLayoutChanged: (change) => { announced.push(change); } });
  const feed = new PersonalFeed();
  const session = { user: { id: userId }, session: {} } as unknown as AuthSession;
  const pdmux = {
    dataSource: source, hosts, prefs, personalFeed: feed, layoutHosts,
    hostServices: new HostServicesService(source.getRepository(HostService), hosts),
    hostGitRoots: new HostGitRootsService(source.getRepository(HostGitRoot), hosts),
    agentRegistry: { isConnected: () => false },
    database: { assertReady: () => undefined }, audit: { recordRequest: async () => undefined },
    access: { host: async (who: AuthSession) => ({ via: "own", homeScope: resolveScopeId(who) }) },
    auth: { requireSession: async (request: Request) => {
      if (cookie !== null && request.headers.get("cookie") !== cookie) throw new AppException("AUTH_REQUIRED", "Sign in", 401);
      return session;
    } },
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  services.register(ACCESS_POLICY, { register: () => undefined } as never);
  services.register(SHARES, { ofHost: async () => [], end: async () => undefined } as never);
  desktopModule.configure?.({} as never, services);
  const plugin = desktopModule.plugin?.({ services, shutdown: new Shutdown() } as unknown as AppContext);
  if (!plugin) throw new Error("The desktop module has no plugin");
  const serving = () => new Elysia().onError(({ error }) => error instanceof AppException
    ? Response.json({ error: { code: error.code } }, { status: error.statusCode })
    : Response.json({ error: { code: String(error) } }, { status: 500 }));
  const app = serving().use(plugin), web = serving().use(pdmuxHttpPlugin({ services } as unknown as AppContext));
  return { router: services.resolve(DESKTOP), app, web, hosts, prefs, feed, announced, session, scope: `personal:${userId}` };
}

export const pane = (id: string, hostId: string): Record<string, unknown> => ({ id, hostId, kind: "attach", session: "main" });

export const payloadOf = (layouts: LayoutView[], name = "default"): Record<string, unknown> | undefined => layouts.find((row) => row.name === name)?.payload;
export const panesOf = (payload: Record<string, unknown> | undefined): Array<string | null> =>
  ((payload?.slots ?? []) as Array<{ hostId: string } | null>).map((slot) => slot?.hostId ?? null);
export const codeOf = (work: Promise<unknown>): Promise<string> => work.then(() => "accepted", (error: unknown) => String((error as { code?: unknown }).code));

type Rows = Record<string, Array<Record<string, unknown>>>;
/** Both databases as a release left them: table -> its rows as SQLite holds them (`how` says what was done). */
interface Left { how: string; desktop: Rows; server: Rows }
async function fill(source: DataSource, rows: Rows): Promise<void> {
  for (const [table, list] of Object.entries(rows)) for (const row of list) {
    const columns = Object.keys(row);
    await source.query(`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, Object.values(row));
  }
}

/** A computer with the desktop app: its database, the app as it runs now, and its own host. */
export interface Computer { data: DataSource; desktop: Side; local: string }

export class World {
  /** This computer's host, the server's, and the id the desktop gave its mirror of that one. */
  local = "";
  remote = "";
  mirror = "";
  mood: ServerMood = "up";
  /** Whom and which workspace the server says the session is, where that is no longer the one it was. */
  context: { userId?: string; scopeId?: string } = {};
  /** The server's answer about the person, where it is not the usual one. */
  identity: (() => Response) | null = null;
  /** Runs while the server holds the desktop's request to this path, before it answers. */
  during: { path: string; run: () => Promise<unknown> } | null = null;
  /** Every change the desktop sent, in order. */
  readonly sent: Array<{ key: string; kind: string; value: Record<string, unknown> | null }> = [];
  desktop!: Side;
  private readonly before = new Map<string, string | undefined>();

  private constructor(readonly server: Side, private readonly serverData: DataSource, public desktopData: DataSource) {}

  /**
   * A computer and its server as the real 0.34.0 left them, both started now with this code. The states were written
   * by running that release's own API modules in this harness, and are not edited (`how` says what was done).
   */
  static async left(name: string): Promise<World> {
    const left = await Bun.file(join(__dirname, "left-by-0.34.0", `${name}.json`)).json() as Left;
    const world = await World.open(left);
    const { selected, accounts } = (await world.desktopData.getRepository(DesktopConnection).findOneByOrFail({ userId: "local" })).state as { selected: string; accounts: Record<string, { url: string; userId: string }> };
    const { url, userId } = accounts[selected]!;
    world.url = url; world.addresses.clear(); world.addresses.add(url);
    world.server.session.user.id = userId;
    world.organizations = [{ id: "org-b", name: "B" }];
    return world;
  }

  static async open(left?: Left): Promise<World> {
    const serverData = await database();
    const member = { of: async (_organizationId: string): Promise<boolean> => true };
    const world = new World(side(serverData, "remote", COOKIE, new LayoutHosts(serverData.getRepository(Host), serverData.getRepository(DesktopRecord), (_userId, organizationId) => member.of(organizationId))), serverData, await database());
    member.of = async (organizationId) => world.member(organizationId);
    for (const [key, value] of Object.entries(RUNTIME)) { world.before.set(key, process.env[key]); process.env[key] = value; }
    spyOn(Bun.stdin, "text").mockResolvedValue(JSON.stringify({ capability: CAPABILITY }));
    await initializeDesktopRuntime(async () => undefined);
    spyOn(DesktopClient.prototype as unknown as { openBridge(): void }, "openBridge").mockImplementation(() => undefined);
    spyOn(globalThis, "fetch").mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => world.answer(new URL(String(input)), init), { preconnect: (): void => {} }));
    if (left) {
      await fill(serverData, left.server); await fill(world.desktopData, left.desktop);
      world.local = (await world.desktopData.getRepository(Host).findOneByOrFail({ label: "this-computer" })).id;
      world.remote = (await serverData.getRepository(Host).findOneByOrFail({ label: "server-box" })).id;
      world.mirror = (await world.desktopData.getRepository(DesktopRecord).findOneBy({ key: `host:server:${world.remote}` }))?.hostId ?? "";
      await world.start();
      return world;
    }
    await world.start();
    world.local = (await world.desktop.hosts.create(world.desktop.scope, { label: "this-computer" })).id;
    world.remote = (await world.server.hosts.create(world.server.scope, { label: "server-box" })).id;
    await world.server.prefs.putLayout("remote", "default", { mode: "split2", slots: [pane("a", world.remote)], revision: Date.now() }, true);
    return world;
  }

  /** A desktop that is signed in, synchronized, and has both computers in the account's layout. */
  static async signedIn(): Promise<World> {
    const world = await World.open();
    expect((await world.signIn()).status).toBe(200);
    world.mirror = (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key: `host:server:${world.remote}` })).hostId!;
    const now = await world.read();
    await world.save({ mode: "split2", slots: [pane("a", world.mirror), pane("b", world.local)], zoomId: null }, "account", now.layouts[0]!.revision);
    await world.sync();
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
    world.sent.splice(0);
    return world;
  }

  /** Whether the person is in an organization now, for what the server says of hosts outside the active one. */
  member: (organizationId: string) => boolean = () => true;
  /** A server from before it said where the hosts of a layout are. */
  older = false;
  /** Whether the person may manage the hosts of an organization (`canManageFleet`); `move` applies it. */
  manager = true;
  /** A server of 0.34.0: any host change of a person who may not manage hosts refuses the whole call. */
  refusesWhole = false;
  /** The addresses this one server answers at, and where the next sign-in goes. */
  readonly addresses = new Set([SERVER]);
  url = SERVER;
  /** What the server says it is; undefined: a server from before it said so. */
  serverId: string | undefined = "server-one";
  /** The workspaces the server says the person is in, besides their own. */
  organizations: Array<{ id: string; name: string }> = [];
  /** The scope of the session the server has now. */
  private get here(): string { return resolveScopeId(this.server.session); }

  /** Selects a workspace on the server (null: the person's own) and connects to it, as the shell's switch does. */
  async move(organizationId: string | null): Promise<void> {
    await this.control("pause");
    await this.moveOnServer(organizationId);
    expect((await this.signIn()).status).toBe(200);
  }
  /** The server alone has the sign-in in another workspace: the app was not told. */
  async moveOnServer(organizationId: string | null): Promise<void> {
    this.server.session.session.activeOrganizationId = organizationId;
    // A fleet manager everywhere unless a test says otherwise: a sync registers this computer's host too.
    this.server.session.user.role = this.manager ? "admin" : "user";
    // Only membership is asked of the auth database: everybody is in every workspace here.
    spyOn((await getAuth().$context).adapter, "findOne").mockResolvedValue({ id: "member" });
  }

  /** Another person signs in to the server on this computer. */
  async become(userId: string): Promise<void> {
    await this.control("disconnect");
    this.server.session.user.id = userId;
    await this.move(null);
  }

  /** A server whose database is from before it heard of a record. */
  async forgetOnServer(key: string): Promise<void> { await this.serverData.getRepository(DesktopRecord).delete({ key }); }

  /** An administrator of the workspace that is open on the server removes a host in the web edition. */
  async removeOnWeb(hostId: string): Promise<void> {
    const { session, web } = this.server;
    const user = { ...session.user };
    Object.assign(session.user, { id: "administrator", role: "admin" });
    try { expect((await web.handle(new Request(`${SERVER}/hosts/${hostId}`, { method: "DELETE", headers: { cookie: COOKIE } }))).status).toBe(200); }
    finally { Object.assign(session.user, { role: undefined }, user); }
  }

  /** The layouts the screens show, and the account's own whatever they show. */
  read(): Promise<PrefsView> { return this.desktop.prefs.read("local"); }
  account(): Promise<PrefsView> { return this.desktop.prefs.readAccount("local"); }

  /** Nothing of the server's ever left as a deletion, and the server still has its host. */
  async expectServerWhole(): Promise<void> {
    expect(this.sent.filter((change) => change.value === null)).toEqual([]);
    expect((await this.server.hosts.list(this.server.scope)).map((host) => host.label)).toContain("server-box");
  }

  /** Starts the desktop's API: again after `stop`, it reads what the last one stored. */
  async start(): Promise<void> {
    this.desktop = side(this.desktopData, "local", null);
    await this.control("attach");
  }
  stop(): void { this.desktop.router.close(); }

  async close(): Promise<void> {
    this.stop(); this.server.router.close();
    for (const [key, value] of this.before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await this.desktopData.destroy(); await this.serverData.destroy();
  }

  /** The computer everything here is done on, and another one with the same server. */
  get computer(): Computer { return { data: this.desktopData, desktop: this.desktop, local: this.local }; }
  use({ data, desktop, local }: Computer): void { this.desktopData = data; this.desktop = desktop; this.local = local; }
  /** Another computer, on which nobody signed in yet. Whoever adds one closes it. */
  async addComputer(): Promise<Computer> {
    const first = this.computer;
    this.desktopData = await database();
    await this.start();
    this.local = (await this.desktop.hosts.create(this.desktop.scope, { label: "another-computer" })).id;
    const added = this.computer;
    this.use(first);
    return added;
  }

  /** What the shell sends (`StackManager.control`). */
  async control(action: string, data: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await this.desktop.app.handle(new Request("http://127.0.0.1/desktop/local/control", {
      method: "POST", headers: { "content-type": "application/json", "x-pdmux-desktop-capability": CAPABILITY, cookie: "local=1" }, body: JSON.stringify({ action, ...data }),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  signIn(): Promise<{ status: number; body: Record<string, unknown> }> { return this.control("connect", { url: this.url, cookie: COOKIE }); }
  sync(): Promise<void> { return this.desktop.router.client!.sync(); }
  async status(): Promise<Record<string, unknown>> {
    return await (await this.desktop.app.handle(new Request("http://127.0.0.1/desktop/status"))).json() as Record<string, unknown>;
  }

  /** The host list as `GET /hosts` makes it. */
  async list(): Promise<Array<Record<string, unknown>>> {
    const { router, hosts, session, scope } = this.desktop;
    return await router.views(session, await hosts.list(scope)) as Array<Record<string, unknown>>;
  }
  async shown(): Promise<string[]> { return (await this.list()).map((host) => String(host.label)).sort(); }

  /** A screen's save as `PUT /prefs/layouts/:name` makes it: the router's lock first, then the write. */
  async save(payload: Record<string, unknown>, madeOn: LayoutSet | null, baseRevision?: number, name = "default"): Promise<LayoutView> {
    const { router, prefs, session } = this.desktop;
    const request = new Request(`http://127.0.0.1/prefs/layouts/${name}`, { method: "PUT" });
    await router.forward(request);
    try { return await prefs.saveScreenLayout(session.user.id, name, payload, undefined, null, baseRevision, madeOn); }
    finally { router.release(request); }
  }

  private async answer(url: URL, init?: RequestInit): Promise<Response> {
    if (!this.addresses.has(url.origin)) throw new Error(`Unexpected request to ${url.origin}`);
    const path = url.pathname.replace(/^\/api/, "");
    if (this.during?.path === path) { const { run } = this.during; this.during = null; await run(); }
    init?.signal?.throwIfAborted();
    if (this.mood === "unreachable") throw new TypeError("Unable to connect. Is the computer able to access the url?");
    if (this.mood !== "up") return Response.json({ error: { code: "REFUSED" } }, { status: this.mood });
    const headers = new Headers(init?.headers);
    if (headers.get("cookie") !== COOKIE) return Response.json({ error: { code: "AUTH_REQUIRED" } }, { status: 401 });
    if (path === "/desktop/context") return Response.json({ version: 1, userId: this.server.session.user.id, scopeId: this.here, organizations: this.organizations, ...(this.serverId ? { server: this.serverId } : {}), ...this.context });
    // The other workspace is empty, and this server side is the first one's alone.
    if (path === "/desktop/sync" && this.context.scopeId) return Response.json({ version: 1, userId: "remote", scopeId: this.context.scopeId, hostIds: {}, conflicts: [], records: [] });
    if (path === "/auth/get-session") return this.identity?.() ?? Response.json({ user: { id: this.server.session.user.id, name: "Remote user", email: "remote@example.test" } });
    if (path === "/notifications") return Response.json(this.server.feed.page(this.here, url.searchParams.get("after")));
    if (path === "/desktop/sync") {
      const { changes } = JSON.parse(String(init?.body)) as { changes: World["sent"] };
      this.sent.push(...changes);
      if (this.refusesWhole && !canManageFleet(this.server.session) && changes.some((change) => change.kind === "host")) {
        return Response.json({ success: false, error: { code: "FLEET_ADMIN_REQUIRED", message: "Fleet administrator access is required" } }, { status: 403 });
      }
      // And it takes no card settings of a host it does not have.
      if (this.refusesWhole) {
        const { hostIds } = await this.server.router.service.sync(this.server.session, { version: 1, deviceId: crypto.randomUUID(), name: "Reader", changes: [] });
        if (changes.some((change) => change.kind === "widgets" && change.value && !(String(change.value.hostKey) in hostIds))) {
          return Response.json({ success: false, error: { code: "DESKTOP_RECORD_INVALID", message: "Unknown preference host" } }, { status: 400 });
        }
      }
      const answer = await this.server.app.handle(new Request(`${url.origin}${path}${url.search}`, { method: "POST", headers, body: String(init?.body) }));
      if (!this.older || !answer.ok) return answer;
      const { elsewhere: _elsewhere, ...rest } = await answer.json() as Record<string, unknown>;
      return Response.json(rest);
    }
    const host = /^\/hosts\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (host) return Response.json({ ...(await this.server.hosts.getView(this.here, host)), online: true, connected: true });
    throw new Error(`Unexpected server request ${path}`);
  }
}
