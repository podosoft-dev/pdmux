import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEVELS, ROUTE_LEVELS, compareRouteTable, routesToDecide } from "./access-levels";

type Route = { method: string; path: string };

/** The server's own routes: `createApp` as `main.ts` builds it, in a process of its own (it opens no database to list them). */
async function serverRoutes(): Promise<Route[]> {
  const dir = await mkdtemp(join(tmpdir(), "pdmux-route-levels-"));
  try {
    const program = `
      const { createApp } = await import("./src/app");
      const { createCoreServices } = await import("./src/core/services");
      const { validateEnv } = await import("./src/config/env.validation");
      const env = validateEnv(process.env);
      const app = createApp({ env, services: createCoreServices(env) });
      process.stdout.write(JSON.stringify(app.routes.map(({ method, path }) => ({ method, path }))) + "\\n");
      process.exit(0);`;
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: join(__dirname, "../.."),
      env: {
        PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "development", DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(dir, "routes.sqlite")}`,
        CACHE_PROVIDER: "memory", OBJECT_STORAGE_PROVIDER: "local", LOCAL_STORAGE_PATH: join(dir, "files"), EVENTS_PROVIDER: "memory", JOBS_PROVIDER: "local",
        BETTER_AUTH_SECRET: "route-levels-test-secret-of-at-least-thirty-two-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002",
        CORS_ORIGIN: "http://127.0.0.1:5001", LOG_LEVEL: "error", PODOKIT_DEV_MIGRATE: "false",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`Listing the routes ended with ${code}: ${err}`);
    return JSON.parse(out.trim().split("\n").at(-1) ?? "[]") as Route[];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let routes: Route[] = [];
beforeAll(async () => { routes = await serverRoutes(); });
afterAll(() => { routes = []; });

describe("the team sharing level table", () => {
  it("[TC-PDTEAM-011] decides every route that names a host, a workflow, a run or a step, and a new route fails until it is decided", () => {
    const decide = routesToDecide(routes);
    // The server really lists them: an empty list would pass the comparison below for nothing.
    expect(decide).toContain("GET /hosts/:hostId");
    expect(decide).toContain("POST /workflows/approvals/:stepId");
    expect(decide).toContain("WS /terminal/ws");
    expect(decide.length).toBeGreaterThan(90);
    expect(compareRouteTable(routes).missing).toEqual([]);

    const added = [...routes, { method: "POST", path: "/hosts/:hostId/reboot" }, { method: "GET", path: "/workflows/runs/:runId/log" }];
    expect(compareRouteTable(added).missing).toEqual(["GET /workflows/runs/:runId/log", "POST /hosts/:hostId/reboot"]);
  });

  it("[TC-PDTEAM-012] a line for a route the server no longer serves fails too", () => {
    expect(compareRouteTable(routes).stale).toEqual([]);
    const renamed = routes.filter(({ method, path }) => !(method === "POST" && path === "/terminal/:hostId/history"));
    expect(compareRouteTable(renamed).stale).toEqual(["POST /terminal/:hostId/history"]);
  });

  it("[TC-PDTEAM-013] every level is view, operate, run or home, and anything else fails", () => {
    expect(compareRouteTable(routes).badLevels).toEqual([]);
    for (const entry of Object.values(ROUTE_LEVELS)) expect(LEVELS).toContain(entry.need);
    const broken = { ...ROUTE_LEVELS, "GET /hosts/:hostId": { need: "" }, "POST /workflows/:workflowId/runs": { need: "admin" } } as unknown as typeof ROUTE_LEVELS;
    expect(compareRouteTable(routes, broken).badLevels).toEqual(["GET /hosts/:hostId", "POST /workflows/:workflowId/runs"]);
    // Host routes never ask for run, workflow routes never for operate.
    for (const [route, entry] of Object.entries(ROUTE_LEVELS)) {
      if (/\/workflows\//.test(route)) expect(entry.need).not.toBe("operate");
      else expect(entry.need).not.toBe("run");
    }
  });
});
