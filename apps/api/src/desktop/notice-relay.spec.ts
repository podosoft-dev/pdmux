import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { syncBatchSchema } from "@pdmux/desktop-protocol";
import type { Repository } from "typeorm";
import { PersonalFeed } from "../notifications/personal-feed";
import { DesktopClient } from "./desktop-client";
import type { DesktopConnection } from "./desktop-connection.entity";
import type { DesktopService } from "./desktop.service";
import { KeyedMutex } from "./keyed-mutex";
import { relayedNotice, relayPage } from "./notice-relay";

afterEach(() => mock.restore());

const SERVER_HOST = "00000000-0000-4000-8000-0000000000aa";
const LOCAL_HOST = "00000000-0000-4000-8000-0000000000bb";
const KEY = `host:server:${SERVER_HOST}`;

function serverItem(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, kind: "session.waiting", at: "2026-12-13T09:00:00.000Z", hostId: SERVER_HOST, hostName: "build-1",
    session: { key: "$1", name: "w1", program: "claude" }, url: "/terminals",
    text: { en: { title: "w1 waits", body: "b" }, ko: { title: "w1 (ko)", body: "b" } },
    ...overrides,
  };
}

describe("[TC-PDNOTIFY-016] a server's notices in the desktop's feed", () => {
  it("maps the server host to this desktop's mirror and keeps the id", () => {
    const item = relayedNotice(serverItem("n1"), new Map([[SERVER_HOST, KEY]]), new Map([[KEY, LOCAL_HOST]]), new Set());
    expect(item).toMatchObject({ id: "n1", hostId: LOCAL_HOST, session: { key: "$1", name: "w1" }, url: "/terminals", kind: "session.waiting" });
  });

  it("drops what it cannot place: an unmirrored host, a malformed item", () => {
    const keys = new Map([[SERVER_HOST, KEY]]);
    expect(relayedNotice(serverItem("n1"), keys, new Map(), new Set())).toBeNull();
    expect(relayedNotice({ id: "n3" }, keys, new Map([[KEY, LOCAL_HOST]]), new Set())).toBeNull();
    expect(relayedNotice(serverItem("n4", { kind: "something.else" }), keys, new Map([[KEY, LOCAL_HOST]]), new Set())).toBeNull();
  });

  it("[TC-PDNOTIFY-029] relays an approval to open on the server's run page, and nothing else of an approval", () => {
    const approval = (url: string) => serverItem("a1", { hostId: null, hostName: null, session: null, kind: "workflow.approval.requested", url });
    expect(relayedNotice(approval("/workflows/runs/r-1"), new Map(), new Map(), new Set())).toMatchObject({ id: "a1", url: "/workflows/runs/r-1", opens: "server", session: null });
    expect(relayedNotice(approval("https://elsewhere.example/workflows/runs/r-1"), new Map(), new Map(), new Set())).toBeNull();
    expect(relayedNotice(approval("/admin"), new Map(), new Map(), new Set())).toBeNull();
    // A session's notice still opens inside the app.
    expect(relayedNotice(serverItem("s1"), new Map([[SERVER_HOST, KEY]]), new Map([[KEY, LOCAL_HOST]]), new Set())).not.toHaveProperty("opens");
  });

  it("drops a notice about this desktop's own host and passes one about a server host", () => {
    const OWN_SERVER_ID = "00000000-0000-4000-8000-0000000000cc";
    const OWN_LOCAL = "00000000-0000-4000-8000-0000000000dd";
    const OWN_KEY = `host:this-device:${OWN_LOCAL}`;
    // The sync's mapping, as `/desktop/sync` returns it (key -> server id) and the local bindings hold it (key -> local id).
    const serverToKey = new Map([[SERVER_HOST, KEY], [OWN_SERVER_ID, OWN_KEY]]);
    const keyToLocal = new Map([[KEY, LOCAL_HOST], [OWN_KEY, OWN_LOCAL]]);
    const own = new Set([OWN_KEY]);
    expect(relayedNotice(serverItem("own", { hostId: OWN_SERVER_ID }), serverToKey, keyToLocal, own)).toBeNull();
    expect(relayedNotice(serverItem("srv"), serverToKey, keyToLocal, own)).toMatchObject({ id: "srv", hostId: LOCAL_HOST });
  });

  it("shows an item that arrives twice once", () => {
    const feed = new PersonalFeed({ epoch: "e1" });
    const item = relayedNotice(serverItem("n1"), new Map([[SERVER_HOST, KEY]]), new Map([[KEY, LOCAL_HOST]]), new Set());
    feed.add("local", item!);
    feed.add("local", item!);
    expect(feed.page("local", "e1.0").items).toHaveLength(1);
  });
});

/** A desktop client against a fake server: `feed` is the server's `/api/notifications`, null for an older server. */
function connected(feed: ((after: string | null) => Response) | null): { client: DesktopClient; relayed: unknown[][]; withdrawn: string[][]; asked: () => number; batches: unknown[] } {
  const service = { origin: "local-device", connectionKey: "", lock: new KeyedMutex(), syncKeys: () => ["hosts:test", "prefs:test"], hostRows: async () => new Map(), snapshot: async () => [], pdmux: { prefs: { startSignedOut: async () => undefined } } } as unknown as DesktopService;
  const store = { findOneBy: async () => null, save: async (value: unknown) => value } as unknown as Repository<DesktopConnection>;
  const relayed: unknown[][] = [];
  const withdrawn: string[][] = [];
  const batches: unknown[] = [];
  let asked = 0;
  const client = new DesktopClient(service, store, {
    syncIntervalMs: 60_000,
    createSocket: () => { throw new Error("no bridge in this test"); },
    serverNotices: async (_session, items, _hostIds, ids) => { relayed.push(items); withdrawn.push([...ids]); },
  });
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/api/desktop/context") return Response.json({ version: 1, userId: "remote", scopeId: "personal:remote", organizations: [] });
    if (url.pathname === "/api/auth/get-session") return Response.json({ user: { id: "remote", name: "Remote user", email: "remote@example.test" } });
    if (url.pathname === "/api/desktop/sync") {
      batches.push(JSON.parse(String(init?.body)));
      return Response.json({ version: 1, userId: "remote", scopeId: "personal:remote", hostIds: { [KEY]: SERVER_HOST }, conflicts: [], records: [] });
    }
    if (url.pathname === "/api/notifications") {
      asked += 1;
      return feed ? feed(url.searchParams.get("after")) : Response.json({ success: false, error: { code: "NOT_FOUND" } }, { status: 404 });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  }, { preconnect: (): void => {} }));
  return { client, relayed, withdrawn, asked: () => asked, batches };
}

describe("[TC-PDCOORD-182] a notice the server took back", () => {
  it("leaves this desktop's feed, which then names it to the page that may show it", () => {
    const feed = new PersonalFeed({ epoch: "e1" });
    const place = (raw: unknown) => relayedNotice(raw, new Map([[SERVER_HOST, KEY]]), new Map([[KEY, LOCAL_HOST]]), new Set());
    relayPage(feed, "local", [serverItem("n1", { kind: "note.waiting" }), serverItem("n2")], [], place);
    const { cursor, items } = feed.page("local", "e1.0");
    expect(items.map((item) => item.id)).toEqual(["n1", "n2"]);
    relayPage(feed, "local", [], ["n1", "never-relayed"], place);
    expect(feed.page("local", cursor)).toMatchObject({ items: [], withdrawn: ["n1"] });
  });

  /** What the desktop hands on after its first read, for the page the server answers then. */
  async function handedOn(page: Record<string, unknown>): Promise<{ relayed: unknown[][]; withdrawn: string[][] }> {
    const f = connected((after) => Response.json(after === null ? { items: [], cursor: "s.5", withdrawn: ["before"] } : page));
    try {
      await f.client.attach({ user: { id: "local" }, session: {} } as never, "local-cookie");
      await f.client.connect("https://server.example.test", "cloud-cookie");
      await f.client.sync();
      return { relayed: f.relayed, withdrawn: f.withdrawn };
    } finally { f.client.disconnect(); }
  }

  it("is handed on by its id, also when nothing new came with it", async () => {
    expect(await handedOn({ items: [], cursor: "s.6", withdrawn: ["n1"] })).toEqual({ relayed: [[]], withdrawn: [["n1"]] });
  });

  it("costs the closing and not the notices when the list cannot be read, or is absent", async () => {
    for (const withdrawn of [undefined, "n1", [7]]) {
      expect(await handedOn({ items: [serverItem("n2")], cursor: "s.6", withdrawn })).toEqual({ relayed: [[serverItem("n2")]], withdrawn: [[]] });
    }
  });
});

describe("[TC-PDNOTIFY-017] the desktop reads its server's feed once per sync, in both protocol directions", () => {
  it("new desktop, new server: starts from now, then relays what came after", async () => {
    let calls = 0;
    const f = connected((after) => {
      calls += 1;
      if (after === null) return Response.json({ items: [], cursor: "s.5" });
      expect(after).toBe("s.5");
      return Response.json({ items: [serverItem("n1")], cursor: "s.6" });
    });
    try {
      await f.client.attach({ user: { id: "local" }, session: {} } as never, "local-cookie");
      await f.client.connect("https://server.example.test", "cloud-cookie");
      expect(f.relayed).toEqual([]);
      await f.client.sync();
      expect(f.relayed).toEqual([[serverItem("n1")]]);
      // One feed read per sync period, beside the sync itself.
      expect(calls).toBe(2);
      expect(f.batches).toHaveLength(2);
    } finally { f.client.disconnect(); }
  });

  it("new desktop, old server: a 404 stops the reads and the sync goes on", async () => {
    const f = connected(null);
    try {
      await f.client.attach({ user: { id: "local" }, session: {} } as never, "local-cookie");
      await f.client.connect("https://server.example.test", "cloud-cookie");
      await f.client.sync();
      await f.client.sync();
      expect(f.asked()).toBe(1);
      expect(f.batches).toHaveLength(3);
      expect((f.client.status() as { error: string | null }).error).toBeNull();
      // The sync batch is unchanged, so an older server's strict schema still accepts it.
      for (const batch of f.batches) expect(syncBatchSchema.safeParse(batch).success).toBe(true);
    } finally { f.client.disconnect(); }
  });

  it("old desktop, new server: nothing the old desktop sends or reads changed", async () => {
    // An old desktop never asks `/notifications`; the server's sync contract is the same strict
    // schema and the same response keys. A batch as an older desktop builds it still parses.
    const older = { version: 1, deviceId: crypto.randomUUID(), name: "PDMux Desktop", changes: [] };
    expect(syncBatchSchema.safeParse(older).success).toBe(true);
    // And a field a newer desktop might add would be refused, which is why none was added.
    expect(syncBatchSchema.safeParse({ ...older, noticesAfter: "s.1" }).success).toBe(false);
  });
});
