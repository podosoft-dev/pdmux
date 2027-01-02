import { describe, expect, it } from "bun:test";
import { ASK_TEXT_MAX, muxActivitySchema } from "@pdmux/protocol";
import type { Repository } from "typeorm";
import type { AuthSession } from "../auth/auth.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { DesktopRouter } from "./desktop-router";
import type { DesktopClient } from "./desktop-client";
import type { DesktopLinks } from "./desktop-links";
import type { DesktopRecord } from "./desktop-record.entity";
import { DesktopService } from "./desktop.service";

const HOST = "6f1c1f9e-8f7a-4e8c-9a51-1d2f3b4c5d6e";
const session = (user: string, org: string): AuthSession => ({ user: { id: user }, session: { activeOrganizationId: org } }) as unknown as AuthSession;

function fixture(hosts: { list: () => Promise<never[]> } = { list: async () => [] }): { router: DesktopRouter; service: DesktopService } {
  const pdmux = {
    auth: { requireSession: async (request: Request) => session(request.headers.get("x-user")!, request.headers.get("x-org")!) },
    hosts,
  } as unknown as PdmuxServices;
  const records = { find: async () => [], exist: async () => false } as unknown as Repository<DesktopRecord>;
  const service = new DesktopService(pdmux, records);
  return { router: new DesktopRouter(service, null), service };
}
function write(method: string, path: string, user: string, org: string): Request {
  return new Request(`http://api.test${path}`, { method, headers: { "x-user": user, "x-org": org } });
}
/** Whether a promise has settled once every queued callback has run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  return done;
}

describe("[TC-PDDESKTOP-015] metadata writes lock only what they change", () => {
  it("[TC-PDDESKTOP-013] removes a mirrored host on the server without contacting its offline desktop", async () => {
    const pdmux = { auth: { requireSession: async () => session("owner", "") }, hosts: { get: async () => ({ id: HOST }) } } as unknown as PdmuxServices;
    const record = { kind: "host", hostId: HOST, origin: "offline-desktop", value: { label: "Offline desktop" }, connectionKey: "" };
    const records = { find: async () => [record] } as unknown as Repository<DesktopRecord>;
    const service = new DesktopService(pdmux, records), router = new DesktopRouter(service, null);
    const request = write("DELETE", `/hosts/${HOST}`, "owner", "");
    try {
      expect(await router.forward(request)).toBeUndefined();
      expect(service.lock.size).toBe(1);
    } finally { router.release(request); }
    expect(service.lock.size).toBe(0);
  });
  it("[TC-PDDESKTOP-015] a slow layout save delays the same user's next write, not another user's", async () => {
    const { router, service } = fixture();
    const slowA = write("PUT", "/prefs/layouts/main", "user-a", "org-1");
    await router.forward(slowA);
    const others = [write("PUT", "/prefs/layouts/main", "user-b", "org-1"), write("PUT", `/prefs/hosts/${HOST}`, "user-c", "org-2")];
    for (const request of others) expect(await settled(router.forward(request))).toBe(true);
    const nextA = write("DELETE", "/prefs/layouts/old", "user-a", "org-2");
    const waiting = router.forward(nextA);
    expect(await settled(waiting)).toBe(false);
    router.release(slowA);
    await waiting;
    for (const request of [nextA, ...others]) router.release(request);
    expect(service.lock.size).toBe(0);
  });

  it("[TC-PDDESKTOP-015] a sync holds the scope's host writes and the user's preference writes only", async () => {
    const { router, service } = fixture();
    const sync = await service.lock.acquire(service.syncKeys(session("user-a", "org-1")));
    const waiting = [write("PATCH", `/hosts/${HOST}`, "user-b", "org-1"), write("PUT", "/prefs/layouts/main", "user-a", "org-2"), write("POST", "/hosts", "user-c", "org-1")];
    const blocked = waiting.map(request => router.forward(request));
    for (const pending of blocked) expect(await settled(pending)).toBe(false);
    const free = [write("DELETE", `/hosts/${HOST}`, "user-b", "org-2"), write("PUT", "/prefs/layouts/main", "user-b", "org-1")];
    for (const request of free) expect(await settled(router.forward(request))).toBe(true);
    sync();
    // Arrival order at the lock is not request order, so release each write once it holds the lock.
    await Promise.all(waiting.map(async (request, index) => { await blocked[index]; router.release(request); }));
    for (const request of free) router.release(request);
    expect(service.lock.size).toBe(0);
  });

  it("[TC-PDDESKTOP-015] releases the lock when a write or a sync fails", async () => {
    const { router, service } = fixture({ list: async () => { throw new Error("database unavailable"); } });
    const failed = write("PUT", "/prefs/layouts/main", "user-a", "org-1");
    await router.forward(failed);
    router.release(failed);
    router.release(failed);
    expect(service.lock.size).toBe(0);
    const batch = { version: 1, deviceId: crypto.randomUUID(), name: "test", changes: [] };
    await expect(service.sync(session("user-a", "org-1"), batch)).rejects.toThrow("database unavailable");
    expect(service.lock.size).toBe(0);
    const next = write("PATCH", `/hosts/${HOST}`, "user-a", "org-1");
    expect(await settled(router.forward(next))).toBe(true);
    router.release(next);
    expect(service.lock.size).toBe(0);
  });
});

describe("a host a desktop app linked, asked for with a key", () => {
  it("[TC-PDAUTO-212][TC-PDAUTO-215] keeps to the two judgements of any other host", async () => {
    const asked = (tier: "read" | "write" | "admin" | null): DesktopRouter => {
      const who = { ...session("owner", ""), ...(tier ? { apiKey: { keyId: "key", tier } } : {}) } as AuthSession;
      const pdmux = { auth: { requireSession: async () => who }, hosts: { get: async () => ({ id: HOST }) } } as unknown as PdmuxServices;
      const record = { kind: "host", hostId: HOST, origin: "offline-desktop", value: { label: "Offline desktop" }, connectionKey: "" };
      return new DesktopRouter(new DesktopService(pdmux, { find: async () => [record] } as unknown as Repository<DesktopRecord>), null);
    };
    // What is let through is asked of the desktop, which is offline here.
    const offline = "DESKTOP_OFFLINE";
    const answer = async (tier: "read" | "write" | "admin" | null, method: string, path: string): Promise<string> => {
      const router = asked(tier), request = write(method, path, "owner", "");
      try { return String((await router.forward(request))?.status); }
      catch (error) { return (error as { code?: string }).code ?? String(error); }
      finally { router.release(request); }
    };
    const table = [];
    for (const tier of ["read", "write", "admin", null] as const) {
      table.push([tier, await answer(tier, "PATCH", `/hosts/${HOST}`), await answer(tier, "PUT", `/hosts/${HOST}/enabled`)]);
    }
    expect(table).toEqual([
      ["read", "API_KEY_FORBIDDEN", "API_KEY_FORBIDDEN"],
      ["write", offline, "API_KEY_FORBIDDEN"],
      ["admin", offline, offline],
      [null, offline, offline],
    ]);
  });
});

describe("[TC-PDDESKTOP-013] relayed host requests", () => {
  it("[TC-PDDESKTOP-013] carries an upload chunk's offset and digest to the original backend", async () => {
    const pdmux = { auth: { requireSession: async () => session("owner", "") }, hosts: { get: async () => ({ id: HOST }) }, agentRegistry: { isConnected: () => false } } as unknown as PdmuxServices;
    const record = { kind: "host", key: "host:other-desktop:source", hostId: HOST, origin: "other-desktop", userId: "owner", value: { label: "Other desktop" }, connectionKey: "" };
    const records = { find: async () => [record] } as unknown as Repository<DesktopRecord>;
    const router = new DesktopRouter(new DesktopService(pdmux, records), null);
    const sent: Record<string, string>[] = [];
    const bridge = { request: async (input: { headers: Record<string, string> }) => { sent.push(input.headers); return Response.json({ id: "entry" }); }, close: () => undefined };
    router.register(session("owner", ""), "other-desktop", { bridge: bridge as never, close: () => undefined });
    const request = new Request(`http://api.test/hosts/${HOST}/file-transfers/job/entries/entry/chunk`, {
      method: "PUT", body: new Uint8Array([1, 2, 3]),
      headers: { "content-type": "application/octet-stream", "x-transfer-offset": "1048576", "x-transfer-sha256": "a".repeat(64) },
    });
    expect((await router.forward(request))?.status).toBe(200);
    expect(sent).toEqual([expect.objectContaining({ "x-transfer-offset": "1048576", "x-transfer-sha256": "a".repeat(64) })]);
  });
});

describe("[TC-PDDESKTOP-031] a host whose desktop is away", () => {
  it("[TC-PDDESKTOP-031] reads as the stored view, offline and read-only, not as 503", async () => {
    const native = { id: HOST, label: "native row", services: [] };
    const pdmux = {
      auth: { requireSession: async () => session("owner", "") },
      hosts: { get: async () => native, getView: async () => native },
      agentRegistry: { isConnected: () => false },
    } as unknown as PdmuxServices;
    const record = {
      id: "r1", kind: "host", hostId: HOST, origin: "away-desktop", key: "host:away-desktop:abc", userId: "owner", connectionKey: "",
      value: { label: "Away desktop" },
      cachedView: { id: "abc", label: "Away desktop", online: true, connected: true, lastSeenAt: "2026-12-13T00:00:00.000Z" },
    };
    const records = { find: async () => [record], exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    // No peer is registered for `away-desktop`: the relay fails with DESKTOP_OFFLINE.
    const router = new DesktopRouter(new DesktopService(pdmux, records), null);
    const response = await router.forward(new Request(`http://api.test/hosts/${HOST}`, { method: "GET" }));
    expect(response?.status).toBe(200);
    const view = await response!.json() as { id: string; label: string; online: boolean; connected: boolean; origin: { readOnly: boolean; deviceId: string } };
    expect(view).toMatchObject({ id: HOST, label: "Away desktop", online: false, connected: false, origin: { readOnly: true, deviceId: "away-desktop" } });
  });
});

describe("[TC-PDDESKTOP-037] a shared host whose own agent is connected", () => {
  function routed(connected: boolean): { router: DesktopRouter; bridged: string[] } {
    const native = { id: HOST, label: "desktop:placeholder", agentVersion: "0.1.46", agentVersionState: "outdated", latestAgentVersion: "0.1.47", online: true, connected: true, sessions: [{ name: "main" }], services: [] };
    const pdmux = {
      auth: { requireSession: async () => session("owner", "") },
      hosts: { get: async () => native, getView: async () => native },
      agentRegistry: { isConnected: (id: string) => connected && id === HOST },
    } as unknown as PdmuxServices;
    const record = {
      id: "r1", kind: "host", hostId: HOST, origin: "laptop", key: "host:laptop:abc", userId: "owner", connectionKey: "",
      value: { label: "Studio Mac", tags: ["desk"], address: null, description: null },
      cachedView: { id: "abc", label: "Studio Mac", online: true, connected: true },
    };
    const records = { find: async () => [record], exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    const router = new DesktopRouter(new DesktopService(pdmux, records), null);
    const bridged: string[] = [];
    if (!connected) router.register(session("owner", ""), "laptop", { bridge: { request: async (input: { path: string }) => { bridged.push(input.path); return Response.json({ id: "abc", label: "Studio Mac", online: true, connected: true, agentVersion: "0.1.46", agentVersionState: "outdated" }); }, close: () => undefined } as never, close: () => undefined });
    return { router, bridged };
  }

  it("takes the usual agent path and shows live state under the desktop's name", async () => {
    const { router } = routed(true);
    expect(await router.forward(new Request(`http://api.test/hosts/${HOST}/metrics`))).toBeUndefined();
    expect(await router.forward(new Request(`http://api.test/terminal/${HOST}/sessions/rename`, { method: "POST" }))).toBeUndefined();
    expect(await router.terminalBinding(new Request(`http://api.test/terminal/ws?hostId=${HOST}`))).toBeNull();
    const view = await (await router.forward(new Request(`http://api.test/hosts/${HOST}`)))!.json() as Record<string, unknown>;
    expect(view).toMatchObject({ id: HOST, label: "Studio Mac", tags: ["desk"], online: true, connected: true, sessions: [{ name: "main" }],
      agentVersionState: "current", latestAgentVersion: "0.1.46", origin: { kind: "desktop", direct: true, readOnly: true, deviceId: "laptop" } });
  });

  it("goes through the desktop without its own agent, and says so", async () => {
    const { router, bridged } = routed(false);
    expect((await router.forward(new Request(`http://api.test/hosts/${HOST}/metrics`)))?.status).toBe(200);
    expect(bridged).toEqual([`/hosts/${HOST}/metrics`]);
    expect(await router.terminalBinding(new Request(`http://api.test/terminal/ws?hostId=${HOST}`))).not.toBeNull();
    const view = await (await router.forward(new Request(`http://api.test/hosts/${HOST}`)))!.json() as Record<string, unknown>;
    expect(view).toMatchObject({ agentVersionState: "current", origin: { direct: false, readOnly: false } });
  });

  it("[TC-PDFILE-041] relays a path resolve like the other files requests, query intact", async () => {
    const query = "session=%243&path=src%2Fa.ts&path=b.md";
    const direct = routed(true).router;
    expect(await direct.forward(new Request(`http://api.test/hosts/${HOST}/files/resolve?${query}`))).toBeUndefined();
    const { router, bridged } = routed(false);
    expect((await router.forward(new Request(`http://api.test/hosts/${HOST}/files/resolve?${query}`)))?.status).toBe(200);
    expect(bridged).toEqual([`/hosts/${HOST}/files/resolve?${query}`]);
    const away = routed(false).router;
    away.close();
    await expect(away.forward(new Request(`http://api.test/hosts/${HOST}/files/resolve?${query}`))).rejects.toMatchObject({ code: "DESKTOP_OFFLINE", statusCode: 503 });
  });

  it("is offline with neither, and never asks its agent to update", async () => {
    const { router } = routed(true);
    await expect(router.forward(new Request(`http://api.test/hosts/${HOST}/agent/update`, { method: "POST" }))).rejects.toMatchObject({ code: "AGENT_UPDATE_DESKTOP_MANAGED", statusCode: 409 });
    const away = routed(false).router;
    away.close();
    await expect(away.forward(new Request(`http://api.test/hosts/${HOST}/metrics`))).rejects.toMatchObject({ code: "DESKTOP_OFFLINE", statusCode: 503 });
  });
});

describe("[TC-PDDESKTOP-040] a shared host's view says where its link stands", () => {
  function routedWith(connected: boolean, states: Map<string, string>): DesktopRouter {
    const native = { id: HOST, label: "desktop:placeholder", agentVersion: "0.1.46", online: connected, connected, sessions: [], services: [] };
    const pdmux = {
      auth: { requireSession: async () => session("owner", "") },
      hosts: { get: async () => native, getView: async () => native },
      agentRegistry: { isConnected: () => connected },
    } as unknown as PdmuxServices;
    const record = { id: "r1", kind: "host", hostId: HOST, origin: "laptop", key: "host:laptop:abc", userId: "owner", connectionKey: "", value: { label: "Studio Mac" }, cachedView: { id: "abc", label: "Studio Mac" } };
    const records = { find: async () => [record], exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    return new DesktopRouter(new DesktopService(pdmux, records), null, { states: async () => states } as unknown as DesktopLinks);
  }
  const origin = async (router: DesktopRouter) => ((await (await router.forward(new Request(`http://api.test/hosts/${HOST}`)))!.json()) as { origin: unknown }).origin;

  it("is ready with a live link token, blocked when cut off, none otherwise", async () => {
    expect(await origin(routedWith(true, new Map([[HOST, "ready"]])))).toEqual({ kind: "desktop", readOnly: true, deviceId: "laptop", direct: true, link: "ready" });
    expect(await origin(routedWith(false, new Map([[HOST, "blocked"]])))).toEqual({ kind: "desktop", readOnly: true, deviceId: "laptop", direct: false, link: "blocked" });
    expect(await origin(routedWith(false, new Map()))).toEqual({ kind: "desktop", readOnly: true, deviceId: "laptop", direct: false, link: "none" });
  });

  it("leaves the web's block switch to this server, not the desktop", async () => {
    expect(await routedWith(false, new Map()).forward(new Request(`http://api.test/hosts/${HOST}/desktop-link`, { method: "PUT" }))).toBeUndefined();
  });
});

describe("[TC-PDAUTO-036] the desktop's host views carry the browser's ask", () => {
  const plan = "p".repeat(ASK_TEXT_MAX);
  const sessions = [{ name: "main", activity: muxActivitySchema.parse({ state: "waiting", source: "hook", profile: "claude", ask: { kind: "question", text: plan, questions: [{ text: "Which one?", options: [{ label: "A" }, { label: "B" }] }] } }) }];
  const browserAsk = { kind: "question", text: "p".repeat(512), questions: [], truncated: true };
  function routed(connected: boolean): DesktopRouter {
    const native = { id: HOST, label: "native row", online: true, connected: true, sessions, services: [] };
    const pdmux = {
      auth: { requireSession: async () => session("owner", "") },
      hosts: { get: async () => native, getView: async () => native },
      agentRegistry: { isConnected: (id: string) => connected && id === HOST },
    } as unknown as PdmuxServices;
    const record = {
      id: "r1", kind: "host", hostId: HOST, origin: "laptop", key: "host:laptop:abc", userId: "owner", connectionKey: "",
      value: { label: "Studio Mac" },
      // A view cached from, or answered by, a desktop that sends the whole ask.
      cachedView: { id: "abc", label: "Studio Mac", online: true, connected: true, sessions },
    };
    const records = { find: async () => [record], exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    const router = new DesktopRouter(new DesktopService(pdmux, records), null);
    if (!connected) router.register(session("owner", ""), "laptop", { bridge: { request: async () => Response.json({ id: "abc", label: "Studio Mac", online: true, connected: true, sessions }), close: () => undefined } as never, close: () => undefined });
    return router;
  }
  const askOf = (view: unknown): unknown => (view as { sessions: Array<{ activity: { ask: unknown } }> }).sessions[0]?.activity.ask;

  it("cuts the single host, whether its own agent or the desktop answers it", async () => {
    for (const connected of [true, false]) {
      const view = await (await routed(connected).forward(new Request(`http://api.test/hosts/${HOST}`)))!.json() as unknown;
      expect({ connected, ask: askOf(view) }).toEqual({ connected, ask: browserAsk });
    }
  });

  it("cuts the list, and leaves the services' view whole", async () => {
    for (const connected of [true, false]) {
      const [view] = await routed(connected).views(session("owner", ""), [{ id: HOST, label: "native row", sessions } as never]);
      expect({ connected, ask: askOf(view) }).toEqual({ connected, ask: browserAsk });
    }
    expect(sessions[0]?.activity.ask?.text).toHaveLength(ASK_TEXT_MAX);
  });
});

describe("[TC-PDAUTO-086] the desktop's host views give a transcript path only at the operate tier and above", () => {
  const transcript = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
  const sessions = [{ name: "main", activity: muxActivitySchema.parse({ state: "busy", source: "hook", profile: "claude", conversation: { id: "3f1c", transcript } }) }];
  function routed(connected: boolean, as: AuthSession): DesktopRouter {
    const native = { id: HOST, label: "native row", online: true, connected: true, sessions, services: [] };
    const pdmux = {
      auth: { requireSession: async () => as },
      hosts: { get: async () => native, getView: async () => native },
      agentRegistry: { isConnected: (id: string) => connected && id === HOST },
    } as unknown as PdmuxServices;
    const record = {
      id: "r1", kind: "host", hostId: HOST, origin: "laptop", key: "host:laptop:abc", userId: "owner", connectionKey: "",
      value: { label: "Studio Mac" },
      cachedView: { id: "abc", label: "Studio Mac", online: true, connected: true, sessions },
    };
    const records = { find: async () => [record], exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    const router = new DesktopRouter(new DesktopService(pdmux, records), null);
    if (!connected) router.register(as, "laptop", { bridge: { request: async () => Response.json({ id: "abc", label: "Studio Mac", online: true, connected: true, sessions }), close: () => undefined } as never, close: () => undefined });
    return router;
  }
  const conversationOf = (view: unknown): unknown => (view as { sessions: Array<{ activity: { conversation?: unknown } }> }).sessions[0]?.activity.conversation;

  it("[TC-PDAUTO-086] keeps it for the owner of a personal fleet and a write key, and drops it for a read key, in the single host and the list, from its own agent or the desktop", async () => {
    const key = (tier: "read" | "write"): AuthSession => ({ ...session("owner", ""), apiKey: { keyId: "k1", name: "ci", userId: "owner", tier, scopes: [], organizationId: null } }) as unknown as AuthSession;
    const cases: Array<[string, AuthSession, boolean]> = [["personal fleet", session("owner", ""), true], ["write key", key("write"), true], ["read key", key("read"), false]];
    for (const [who, as, reads] of cases) {
      for (const connected of [true, false]) {
        const router = routed(connected, as);
        const single = await (await router.forward(new Request(`http://api.test/hosts/${HOST}`)))!.json() as unknown;
        const [listed] = await router.views(as, [{ id: HOST, label: "native row", sessions } as never]);
        const want = reads ? { id: "3f1c", transcript } : { id: "3f1c" };
        expect([who, connected, conversationOf(single), conversationOf(listed)]).toEqual([who, connected, want, want]);
      }
    }
    // What the services and the cache hold keeps it.
    expect(sessions[0]?.activity.conversation).toEqual({ id: "3f1c", transcript });
  });
});

describe("[TC-PDDESKTOP-072] the desktop app's host list asks for the server's hosts together", () => {
  const four = ["a", "b", "c", "d"];
  /** The app with these server hosts, four by default; `answer` is what the server does with the request for one of them. */
  function appWith(answer: (name: string, signal: AbortSignal) => Promise<Response>, waitMs: number, names = four): Promise<Array<Record<string, unknown>>> {
    const pdmux = { agentRegistry: { isConnected: () => false } } as unknown as PdmuxServices;
    const bindings = names.map((name) => ({ id: `r-${name}`, kind: "host", hostId: name, origin: "server", key: `host:${name}`, userId: "owner", connectionKey: "",
      value: { label: `Host ${name}` }, cachedView: { id: name, label: `Host ${name}`, online: true, connected: true, sessions: [] } }));
    const records = { find: async () => bindings, exist: async () => true, update: async () => undefined } as unknown as Repository<DesktopRecord>;
    const client = {
      requireProfile: () => undefined,
      access: async () => ({ signedIn: true, deviceId: "laptop", connectedBefore: true, connection: "account-a" }),
      cloudRequest: (input: { hostKey: string }, _body: null, signal: AbortSignal) => answer(input.hostKey.slice(5), signal),
    } as unknown as DesktopClient;
    const service = new DesktopService(pdmux, records);
    service.origin = "laptop";
    return new DesktopRouter(service, client, null, waitMs).views(session("owner", ""), names.map((id) => ({ id, label: id, sessions: [], services: [] })) as never) as Promise<Array<Record<string, unknown>>>;
  }
  const never = (signal: AbortSignal) => new Promise<Response>((_accept, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
  const shown = (views: Array<Record<string, unknown>>) => views.map((view) => [view.id, view.connected, (view.origin as { readOnly: boolean }).readOnly]);

  it("asks for every host before the first one answers, and keeps the list's order", async () => {
    const asked: string[] = [];
    let release = (): void => undefined;
    const all = new Promise<void>((accept) => { release = accept; });
    const views = await appWith(async (name) => {
      asked.push(name);
      if (asked.length === four.length) release();
      await all;
      // The later hosts answer first.
      await Bun.sleep((four.length - four.indexOf(name)) * 5);
      return Response.json({ id: name, label: `Host ${name}`, online: true, connected: true, sessions: [] });
    }, 1_000);
    expect(asked).toEqual(four);
    expect(shown(views)).toEqual(four.map((name) => [name, true, false]));
  });

  it("gives up on all of them at one moment, and shows those that answered as connected", async () => {
    const before = performance.now();
    const views = await appWith((name, signal) => name === "c"
      ? Promise.resolve(Response.json({ id: name, label: "Host c", online: true, connected: true, sessions: [] })) : never(signal), 300);
    expect(performance.now() - before).toBeLessThan(600);
    expect(shown(views)).toEqual([["a", false, true], ["b", false, true], ["c", true, false], ["d", false, true]]);
  });

  it("asks a long list a few at a time, so it never uses up the bridge, and still stops at one moment", async () => {
    const many = Array.from({ length: 30 }, (_, at) => `h${at}`);
    let open = 0;
    let most = 0;
    const views = await appWith(async (name) => {
      most = Math.max(most, ++open);
      await Bun.sleep(1);
      open -= 1;
      return Response.json({ id: name, label: name, online: true, connected: true, sessions: [] });
    }, 5_000, many);
    expect(most).toBe(8);
    expect(shown(views)).toEqual(many.map((name) => [name, true, false]));

    const before = performance.now();
    const silent = await appWith((_name, signal) => signal.aborted ? Promise.reject(signal.reason) : never(signal), 300, many);
    expect(performance.now() - before).toBeLessThan(600);
    expect(shown(silent)).toEqual(many.map((name) => [name, false, true]));
  });
});
