import { getAuth } from "../auth/auth-provider";
import { DesktopAgentCache } from "./agent-cache";
import { resolveScopeId } from "../fleet/session-scope";
import { Elysia, t } from "elysia";
import { DESKTOP_BRIDGE_PATH, DESKTOP_PROTOCOL_VERSION, MAX_FRAME_BYTES } from "@pdmux/desktop-protocol";
import { AppException } from "../common/app-exception";
import { ACCESS_POLICY, type PodokitModule, type ServiceKey } from "../core/services";
import { GOING_AWAY } from "../core/shutdown";
import { PDMUX } from "../pdmux/pdmux.services";
import type { AuthSession } from "../auth/auth.service";
import { DesktopRecord } from "./desktop-record.entity";
import { DesktopConnection } from "./desktop-connection.entity";
import { DesktopLink, DesktopLinkBlock } from "./desktop-link.entity";
import { DesktopLinks, fleetManagerCheck } from "./desktop-links";
import { DesktopService, hostsLockKey, prefsLockKey } from "./desktop.service";
import { DesktopClient, isServerIconPath } from "./desktop-client";
import { relayedNotice, RelayedNotices, relayPage } from "./notice-relay";
import { serverIdentity } from "./server-identity";
import { SignedOutView } from "./signed-out";
import { refuseKeyOnBridge } from "../auth/key-surface";
import { DesktopBridge } from "./bridge";
import { DesktopRouter, desktopManagedVersion, requireCurrentScope } from "./desktop-router";
import { isDesktopRuntime, requireDesktopCapability } from "./local-auth";

export const DESKTOP = Symbol("desktop") as ServiceKey<DesktopRouter>;
export const DESKTOP_HTTP_ROUTES = ["GET /desktop/capabilities", "GET /desktop/context", "POST /desktop/sync", "GET /desktop/status", "POST /desktop/resolve", "PUT /desktop/appearance", "GET /desktop/agents", "GET /desktop/appearance", "GET /desktop/agents/:version", "GET /desktop/agents/:version/:file", "POST /desktop/agents/:version/prefetch", "POST /desktop/link", "DELETE /desktop/link", "PUT /hosts/:hostId/desktop-link"] as const;
/** How often links whose user was removed or lost fleet access are ended while their agent stays connected. */
const LINK_SWEEP_MS = 60_000;

const linkBody = t.Object({ deviceId: t.String({ pattern: "^[0-9a-fA-F-]{36}$" }), key: t.String({ minLength: 1, maxLength: 256 }) });

export const desktopModule: PodokitModule = {
  name: "pdmux.desktop",
  configure: (_env, services) => {
    const pdmux = services.resolve(PDMUX);
    const service = new DesktopService(pdmux, pdmux.dataSource.getRepository(DesktopRecord));
    const relayedNotices = new RelayedNotices(pdmux.personalFeed);
    const connectionLeft = (): void => { router.closeServerTerminals(); relayedNotices.withdrawAll(); };
    const client = isDesktopRuntime() ? new DesktopClient(service, pdmux.dataSource.getRepository(DesktopConnection), {
      // A server host's notices are produced by the server; the desktop brings them into its own feed.
      serverNotices: async (session, items, hostIds, withdrawn, current) => {
        const serverToKey = new Map(Object.entries(hostIds).map(([key, id]) => [id, key]));
        const hosts = (await service.bindings(session)).filter((row) => row.kind === "host");
        const keyToLocal = new Map(hosts.flatMap((row) => (row.hostId ? [[row.key, row.hostId] as const] : [])));
        // This device's own hosts: the embedded API notices for them already.
        const ownKeys = new Set(hosts.filter((row) => row.origin === service.origin).map((row) => row.key));
        const scope = resolveScopeId(session);
        // Signed out while the rows were read: the notices would stay with nobody left to take them back.
        if (!current()) return;
        relayedNotices.note(scope, relayPage(pdmux.personalFeed, scope, items, withdrawn, (raw) => relayedNotice(raw, serverToKey, keyToLocal, ownKeys)));
      },
      signInChanged: async (session, signedIn) => {
        if (!signedIn) connectionLeft();
        await pdmux.prefs.announceSet(session.user.id);
      },
      connectionLeft,
    }) : null;
    // The server link lives on the server only: a desktop runtime never hosts another desktop's agent.
    const links = client ? null : new DesktopLinks(service, pdmux.dataSource.getRepository(DesktopRecord), pdmux.dataSource.getRepository(DesktopLink),
      pdmux.dataSource.getRepository(DesktopLinkBlock), fleetManagerCheck(async (model, where) => (await getAuth().$context).adapter.findOne<Record<string, unknown>>({ model, where })));
    const router = new DesktopRouter(service, client, links);
    if (client) {
      const signedOut = new SignedOutView(client, pdmux.dataSource.getRepository(DesktopRecord), service);
      pdmux.hosts.setHiddenHosts(scopeId => signedOut.hidden(scopeId));
      pdmux.prefs.setLayoutSets(signedOut);
    }
    if (links) {
      pdmux.hosts.setDesktopLinkPolicy(links);
      // Before the row and its tokens go: the link agent hears 4005, not 4004, and its later
      // reconnects keep getting the link's own refusal.
      pdmux.hosts.addRemovingGuard(hostId => links.removeHost(hostId));
      // Every view of a shared row, wherever it is read (list, detail, events, MCP), offers no update.
      pdmux.hosts.addViewExtension(async (_organizationId, views) => {
        const shared = await links.shared(views.map(view => view.id));
        return shared.size === 0 ? views : views.map(view => shared.has(view.id) ? { ...view, ...desktopManagedVersion(view) } : view);
      });
    }
    pdmux.hosts.setNativeConnectionGuard(async (scope, id) => {
      const rows = await pdmux.dataSource.getRepository(DesktopRecord).find({ where: { scopeId: scope, hostId: id } });
      if (rows.some(row => row.origin !== service.origin)) throw new AppException("DESKTOP_OPERATION_DENIED", "Manage host credentials on its original backend", 403);
    });
    services.register(DESKTOP, router, () => router.close());
    const policy = services.resolve(ACCESS_POLICY);
    policy.register("GET", "/desktop/capabilities", "public");
    policy.register("POST", "/desktop/local/control", "public");
    policy.register("GET", "/desktop/agents/:version/:file", "public");
    policy.register("*", DESKTOP_BRIDGE_PATH, "public");
  },
  plugin: ({ services, shutdown }) => {
    const router = services.resolve(DESKTOP);
    const pdmux = router.service.pdmux;
    const agents = new DesktopAgentCache();
    const contexts = new WeakMap<Request, { session: AuthSession; deviceId: string }>();
    const peers = new WeakMap<object, { bridge: DesktopBridge; close: () => void; alive: boolean }>();
    if (router.links) {
      const links = router.links;
      const timer = setInterval(() => { void links.sweep().catch(() => undefined); }, LINK_SWEEP_MS);
      shutdown.onShutdown(() => clearInterval(timer));
    }
    return new Elysia({ name: "pdmux.desktop" })
      .get("/desktop/capabilities", () => ({ version: DESKTOP_PROTOCOL_VERSION, local: isDesktopRuntime() }))
      .get("/desktop/context", async ({ request }) => {
        const session = await pdmux.auth.requireSession(request); await requireCurrentScope(session);
        if (router.client) return { version: DESKTOP_PROTOCOL_VERSION, userId: session.user.id, scopeId: resolveScopeId(session), organizations: [] };
        const auth = await getAuth().$context;
        const members = await auth.adapter.findMany<{ organizationId: string }>({ model: "member", where: [{ field: "userId", value: session.user.id }], limit: 100 });
        const organizations = await Promise.all(members.map(member => auth.adapter.findOne<{ id: string; name: string }>({ model: "organization", where: [{ field: "id", value: member.organizationId }] })));
        return { version: DESKTOP_PROTOCOL_VERSION, server: serverIdentity(session), userId: session.user.id, scopeId: resolveScopeId(session), organizations: organizations.filter((value): value is { id: string; name: string } => value !== null).map(({ id, name }) => ({ id, name })) };
      })
      .post("/desktop/sync", async ({ request, body }) => {
        const session = await pdmux.auth.requireSession(request); await requireCurrentScope(session);
        return router.service.sync(session, body);
      }, { body: t.Unknown() })
      .post("/desktop/link", async ({ request, body }) => {
        const session = await pdmux.auth.requireInteractiveSession(request); await requireCurrentScope(session);
        if (!router.links) throw new AppException("DESKTOP_LINK_UNAVAILABLE", "Only a server can link a desktop", 404);
        return Response.json(await router.service.lock.run([hostsLockKey(session)], () => router.links!.mint(session, body)), { headers: { "cache-control": "no-store" } });
      }, { body: linkBody })
      .delete("/desktop/link", async ({ request, body }) => {
        const session = await pdmux.auth.requireInteractiveSession(request); await requireCurrentScope(session);
        if (!router.links) throw new AppException("DESKTOP_LINK_UNAVAILABLE", "Only a server can link a desktop", 404);
        await router.links.revoke(session, body);
        return new Response(null, { status: 204 });
      }, { body: linkBody })
      .put("/hosts/:hostId/desktop-link", async ({ request, params, body }) => {
        const session = await pdmux.auth.requireSession(request); await requireCurrentScope(session);
        if (!router.links) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        await router.links.setAllowed(session, params.hostId, body.allowed);
        return new Response(null, { status: 204 });
      }, { params: t.Object({ hostId: t.String({ format: "uuid" }) }), body: t.Object({ allowed: t.Boolean() }) })
      .get("/desktop/agents", async () => Response.json(await agents.current()))
      .get("/desktop/appearance", async ({ request }) => {
        const session = await pdmux.auth.requireSession(request);
        // ⚠ Response.json, not a bare return: Elysia sends a returned null as 200 with an EMPTY body,
        // which `response.json()` cannot read. The appearance sync then never set its baseline and
        // never wrote an account's first record (TC-PDWEB-121).
        return Response.json((await router.service.bindings(session)).find(row => row.kind === "appearance")?.value ?? null);
      })
      .get("/desktop/agents/:version", ({ params }) => agents.list(params.version))
      .get("/desktop/agents/:version/:file", async ({ params }) => new Response(Bun.file(await agents.ensure(params.version, params.file)), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }))
      .post("/desktop/agents/:version/prefetch", async ({ params, body }) => { await agents.ensure(params.version, body.file); return agents.list(params.version); }, { body: t.Object({ file: t.String() }) })
      .get("/desktop/status", async ({ request }) => {
        if (router.client) router.client.requireProfile(await pdmux.auth.requireSession(request));
        return router.client?.status() ?? { local: false };
      })
      .all("/desktop/server/*", async ({ request, params, body }) => {
        if (!router.client) throw new AppException("DESKTOP_REQUIRED", "This action needs the desktop app", 404);
        const session = await pdmux.auth.requireSession(request);
        const path = `/${params["*"]}`;
        if (request.method === "GET" && isServerIconPath(path)) return router.client.serverIcons(session, path, request.signal);
        return router.client.serverSettingsRequest(session, request.method, path, body, request.signal);
      }, { detail: { hide: true } })
      .post("/desktop/resolve", async ({ request, body }) => {
        if (!router.client) throw new AppException("DESKTOP_REQUIRED", "This action needs the desktop app", 409);
        router.client.requireProfile(await pdmux.auth.requireSession(request));
        await router.client.sync(body); return router.client.status();
      }, { body: t.Object({ key: t.String({ maxLength: 256 }), choice: t.Union([t.Literal("local"), t.Literal("server")]) }) })
      .put("/desktop/appearance", async ({ request, body }) => {
        const session = await pdmux.auth.requireSession(request);
        await router.service.lock.run([prefsLockKey(session)], () => router.service.apply(session, { key: "appearance", kind: "appearance", origin: "personal", value: body }));
        return body;
      }, { body: t.Object({ theme: t.Union([t.Literal("light"), t.Literal("dark"), t.Literal("system")]), locale: t.Union([t.Literal("en"), t.Literal("ko")]) }) })
      .post("/desktop/local/control", async ({ request, body }) => {
        try { requireDesktopCapability(request); } catch { throw new AppException("NOT_FOUND", "Not found", 404); }
        if (!router.client) throw new AppException("DESKTOP_REQUIRED", "Desktop runtime is not active", 404);
        const session = await pdmux.auth.requireSession(request);
        await router.client.attach(session, request.headers.get("cookie") ?? "");
        if (body.action === "connect") {
          if (!body.url || !body.cookie) throw new AppException("DESKTOP_SERVER_INVALID", "Missing server connection", 400);
          await router.client.connect(body.url, body.cookie);
        } else if (body.action === "disconnect") await router.client.signOut("person");
        else if (body.action === "pause") router.client.disconnect();
        else if (body.action === "saved-session") await router.client.withSession();
        else if (body.action === "signed-out") await router.client.withoutSession();
        else if (body.action === "link-target") {
          if (!body.hostId) throw new AppException("VALIDATION_ERROR", "Missing host", 400);
          return { target: await router.client.linkTarget(body.hostId), account: router.client.linkAccount() };
        }
        return router.client.status();
      }, { body: t.Object({ action: t.Union([t.Literal("attach"), t.Literal("connect"), t.Literal("disconnect"), t.Literal("pause"), t.Literal("saved-session"), t.Literal("signed-out"), t.Literal("link-target")]), url: t.Optional(t.String()), cookie: t.Optional(t.String()), hostId: t.Optional(t.String({ format: "uuid" })) }), detail: { hide: true } })
      .ws(DESKTOP_BRIDGE_PATH, {
        maxPayloadLength: MAX_FRAME_BYTES,
        beforeHandle: async ({ request }) => {
          try {
            if (router.client) throw new AppException("DESKTOP_OPERATION_DENIED", "A desktop cannot host another bridge", 403);
            const origin = request.headers.get("origin");
            const allowed = (process.env.CORS_ORIGIN ?? "").split(",").map(value => value.trim());
            if (!origin || !allowed.includes(origin)) throw new AppException("DESKTOP_ORIGIN_DENIED", "Origin is not allowed", 403);
            const session = await pdmux.auth.requireSession(request); refuseKeyOnBridge(session); await requireCurrentScope(session);
            const url = new URL(request.url); const deviceId = url.searchParams.get("deviceId") ?? "";
            if (!/^[0-9a-f-]{36}$/i.test(deviceId) || url.searchParams.get("version") !== String(DESKTOP_PROTOCOL_VERSION)) throw new AppException("DESKTOP_PROTOCOL_UNSUPPORTED", "Unsupported desktop protocol", 400);
            contexts.set(request, { session, deviceId });
          } catch (error) {
            return Response.json({ success: false, error: { code: error instanceof AppException ? error.code : "DESKTOP_AUTH_REQUIRED", message: "Desktop connection rejected" } }, { status: error instanceof AppException ? error.statusCode : 401 });
          }
          return undefined;
        },
        open: ws => {
          const context = contexts.get(ws.data.request); contexts.delete(ws.data.request);
          if (!context) { ws.close(1008); return; }
          const bridge = new DesktopBridge(data => { if (ws.send(data) === -1) ws.close(1008, "slow peer"); }, async () => new Response(null, { status: 403 }), () => ws.close(1008));
          const unregister = router.register(context.session, context.deviceId, { bridge, close: () => ws.close(1000) });
          let checking = false;
          const timer = setInterval(() => {
            if (checking) return;
            const peer = peers.get(ws.raw);
            if (!peer?.alive) { ws.close(1008, "ping timeout"); return; }
            peer.alive = false;
            checking = true;
            void pdmux.auth.requireSession(new Request(ws.data.request.url, { headers: ws.data.request.headers })).then(async current => {
              await requireCurrentScope(current);
              if (router.peerKey(current, context.deviceId) !== router.peerKey(context.session, context.deviceId)) ws.close(1008, "workspace changed");
              else ws.raw.ping();
            }).catch(() => ws.close(1008, "session expired")).finally(() => { checking = false; });
          }, 5_000);
          // The desktop reopens its bridge on its sync interval, so a stopping API ends it at once.
          const leave = shutdown.onShutdown(() => ws.close(GOING_AWAY, "Server shutting down"));
          peers.set(ws.raw, { bridge, alive: true, close: () => { clearInterval(timer); unregister(); leave(); } });
        },
        message: (ws, message) => peers.get(ws.raw)?.bridge.receive(typeof message === "string" ? message : JSON.stringify(message)),
        pong: ws => { const peer = peers.get("raw" in ws ? ws.raw : ws); if (peer) peer.alive = true; },
        close: ws => { peers.get(ws.raw)?.close(); peers.delete(ws.raw); },
      });
  },
};
