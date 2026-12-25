import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { AppException } from "../common/app-exception";
import { type AppContext, RequestGuardRegistry } from "../core/services";
import { redisModule } from "../redis/redis.module";
import { IMAGE_POLICY, registerInheritedRoutes } from "./inherited-routes";

const guards = new RequestGuardRegistry();
registerInheritedRoutes(guards);

describe("the cache's routes", () => {
  /** PodoKit's own routes over a store that is only a map, behind the guard as the app runs it. */
  function app(guarded: boolean) {
    const kept = new Map([["rate-limit:someone", "7"]]);
    const redis = { get: async (key: string) => kept.get(key) ?? null, set: async (key: string, value: string) => void kept.set(key, value), isUnavailable: () => false };
    const plugin = redisModule.plugin!({ services: { resolve: () => redis } } as unknown as AppContext);
    const server = new Elysia()
      .onRequest(async ({ request }) => { if (guarded) await guards.run({ request, setHeader: () => undefined }); })
      .onError(({ error }) => (error instanceof AppException ? Response.json({ code: error.code }, { status: error.statusCode }) : undefined))
      .use(plugin);
    const ask = async (method: string, path: string): Promise<number> => (await server.handle(new Request(`http://localhost${path}`, {
      method, ...(method === "PUT" ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "0" }) } : {}),
    }))).status;
    return { kept, ask };
  }

  it("[TC-PDMCP-526] neither give nor change a value another part of the server keeps, for anybody", async () => {
    const name = "/cache/rate-limit:someone";
    // Without the guard they do, so the answers below are the guard's.
    const open = app(false);
    expect([await open.ask("GET", name), await open.ask("PUT", name)]).toEqual([200, 200]);
    expect(open.kept.get("rate-limit:someone")).toBe("0");

    const { kept, ask } = app(true);
    for (const path of [name, `${name}/`, "//cache//rate-limit:someone", "/Cache/rate-limit:someone", "/%63ache/rate-limit:someone", "/cache%2frate-limit:someone", "/cache/pdmux:mine"]) {
      for (const method of ["GET", "PUT"]) expect([path, method, await ask(method, path)]).toEqual([path, method, 404]);
    }
    expect([...kept]).toEqual([["rate-limit:someone", "7"]]);
  });
});

describe("the images anybody is served", () => {
  it("[TC-PDMCP-523] go out so that nothing in them runs, however the path is written, and nothing else is changed", async () => {
    const headers = async (path: string): Promise<Record<string, string>> => {
      const set: Record<string, string> = {};
      await guards.run({ request: new Request(`http://localhost${path}`), setHeader: (name, value) => { set[name] = value; } });
      return set;
    };
    const safe = { "content-security-policy": IMAGE_POLICY, "x-content-type-options": "nosniff" };
    for (const path of ["/site/favicon", "/site/favicon?v=1", "/site/favicon/", "//site//favicon", "/Site/Favicon", "/site/%66avicon", "/profile-images/a.png"]) {
      expect([path, await headers(path)]).toEqual([path, safe]);
    }
    for (const path of ["/site/settings", "/account/profile-image", "/hosts"]) expect([path, await headers(path)]).toEqual([path, {}]);
  });
});
