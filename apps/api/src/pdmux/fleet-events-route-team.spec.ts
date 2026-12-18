import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import { MEMBERSHIPS, type Memberships } from "../auth/memberships";
import { ServiceRegistry, type AppContext } from "../core/services";
import { Shutdown } from "../core/shutdown";
import { actor, shareWorld, who } from "../shares/share-world";
import { SHARES } from "../shares/shares.http";
import { pdmuxHttpPlugin } from "./pdmux.http";
import { PDMUX, type PdmuxServices } from "./pdmux.services";

/**
 * `GET /fleet/events` as the API mounts it: the route's own wiring of the shared hosts, over the real
 * share rows and memberships (SQLite) and the real access decision. Only the event bus is fake.
 */

const HOSTS_CHANGED = 'data: {"type":"hosts.changed"}\n\n';

let world: Awaited<ReturnType<typeof shareWorld>>;
let shared = "";
const listeners = new Set<(event: unknown) => void>();
const publish = (event: unknown): void => { for (const listener of listeners) listener(event); };

beforeEach(async () => {
  world = await shareWorld();
  listeners.clear();
  shared = await world.host("personal:owner", "owner-box");
});
afterEach(async () => world.close());

function application(withTeams: boolean): Elysia {
  const services = new ServiceRegistry();
  const pdmux = {
    dataSource: world.db,
    database: { assertReady: (): void => undefined },
    auth: { guard: async (): Promise<void> => undefined, requireSession: async (): Promise<AuthSession> => who("member") as unknown as AuthSession },
    hosts: { listIds: async (): Promise<string[]> => [] },
    hostEvents: {
      subscribe: async (listener: (event: unknown) => void): Promise<() => void> => { listeners.add(listener); return (): void => { listeners.delete(listener); }; },
      onInterruption: (): (() => void) => () => undefined,
    },
    access: world.access,
  } as unknown as PdmuxServices;
  services.register(PDMUX, pdmux);
  services.register(SHARES, world.shares);
  if (withTeams) {
    services.register(MEMBERSHIPS, { ...world.memberships, organizationRoles: async () => ["member"] } as unknown as Memberships);
  }
  return new Elysia().use(pdmuxHttpPlugin({ services, shutdown: new Shutdown() } as unknown as AppContext)) as unknown as Elysia;
}

async function open(app: Elysia) {
  const abort = new AbortController();
  const response = await app.handle(new Request("http://localhost/fleet/events", { signal: abort.signal }));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const seen: string[] = [];
  void (async (): Promise<void> => {
    for (;;) {
      const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (next.done) return;
      seen.push(decode.decode(next.value));
    }
  })();
  await Bun.sleep(20);
  expect(seen.shift()).toContain('"ready"');
  return {
    /** A heartbeat of the shared host, then what the stream said of it within one flush. */
    heartbeat: async (): Promise<string[]> => {
      seen.length = 0;
      publish({ type: "host.heartbeat", hostId: shared });
      await Bun.sleep(350);
      return seen.splice(0).filter((line) => !line.includes('"heartbeat"'));
    },
    close: async (): Promise<void> => { abort.abort(); await reader.cancel().catch(() => undefined); },
  };
}

describe("the fleet stream route and the hosts shared to the person", () => {
  it("[TC-PDTEAM-106] a member hears the host shared whole to their team; where there are no teams, nothing", async () => {
    await world.shares.create(who("owner"), actor("owner"), { resourceType: "host", hostId: shared, teamId: "t1", level: "view" });
    const stream = await open(application(true));
    try { expect(await stream.heartbeat()).toEqual([HOSTS_CHANGED]); } finally { await stream.close(); }
    const desktop = await open(application(false));
    try { expect(await desktop.heartbeat()).toEqual([]); } finally { await desktop.close(); }
  });

  it("[TC-PDTEAM-031][TC-PDTEAM-033] once the owner leaves the team the host is not heard, also after they join again", async () => {
    await world.shares.create(who("owner"), actor("owner"), { resourceType: "host", hostId: shared, teamId: "t1", level: "operate", confirmOperate: true });
    const stream = await open(application(true));
    try {
      expect(await stream.heartbeat()).toEqual([HOSTS_CHANGED]);
      // No notice of the change: the binding to the owner's membership is what ends it.
      await world.setTeams("owner", ["t2"]);
      expect(await stream.heartbeat()).toEqual([]);
      await world.setTeams("owner", ["t1", "t2"]);
      expect(await stream.heartbeat()).toEqual([]);
    } finally { await stream.close(); }
  });

  it("[TC-PDTEAM-106] a share of one session brings nothing of its host", async () => {
    await world.shares.create(who("owner"), actor("owner"), { resourceType: "session", hostId: shared, sessionKey: "00000000-0000-4000-8000-00000000a001", teamId: "t1", level: "view" });
    const stream = await open(application(true));
    try { expect(await stream.heartbeat()).toEqual([]); } finally { await stream.close(); }
  });
});
