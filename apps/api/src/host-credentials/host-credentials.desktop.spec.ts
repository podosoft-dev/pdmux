import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { ServiceRegistry, type AppContext } from "../core/services";
import { Shutdown } from "../core/shutdown";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { shareWorld } from "../shares/share-world";
import { SHARES } from "../shares/shares.http";

/** The desktop app has the routes of a server, and answers that it has no host credentials to all of these. */

const MARKER = { PDMUX_DESKTOP_RUNTIME: "1", DATABASE_PROVIDER: "sqlite", HOST: "127.0.0.1" };
let before: Record<string, string | undefined>;
let world: Awaited<ReturnType<typeof shareWorld>>;
beforeEach(async () => {
  world = await shareWorld();
  before = Object.fromEntries(Object.keys(MARKER).map((key) => [key, process.env[key]]));
});
afterEach(async () => {
  for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await world.close();
});

describe("host credentials in the desktop app", () => {
  it("[TC-PDHOST-087] are not there, for its owner either", async () => {
    const services = new ServiceRegistry();
    services.register(PDMUX, {
      dataSource: world.db, access: world.access,
      database: { assertReady: () => undefined },
      auth: { requireSession: async () => ({ user: { id: "owner", role: "admin" }, session: {} }) },
      hostCredentials: { list: async () => ({ credentials: [], withdrawing: [] }) },
    } as unknown as PdmuxServices);
    services.register(SHARES, world.shares);
    const app = new Elysia()
      .onError(({ error, set }) => {
        const { code, statusCode } = error as { code?: string; statusCode?: number };
        set.status = statusCode ?? 500;
        return { code };
      })
      .use(pdmuxHttpPlugin({ services, shutdown: new Shutdown() } as unknown as AppContext)) as unknown as Elysia;
    const ask = async (method: string, path: string): Promise<[number, unknown]> => {
      const response = await app.handle(new Request(`http://localhost/host-credentials${path}`, { method, ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }) }));
      return [response.status, (await response.json() as { code?: string }).code];
    };
    expect(await ask("GET", "")).toEqual([200, undefined]);
    Object.assign(process.env, MARKER);
    for (const [method, path] of [["GET", ""], ["POST", ""], ["PUT", "/x"], ["DELETE", "/x"], ["POST", "/preview"]] as const) {
      expect([method, path, await ask(method, path)]).toEqual([method, path, [404, "CREDENTIALS_UNAVAILABLE"]]);
    }
  });
});
