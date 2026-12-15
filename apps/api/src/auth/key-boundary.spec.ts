import { describe, expect, test } from "bun:test";
import { envAuthConfig } from "@podosoft/podokit-auth";
import { Elysia } from "elysia";
import { ApiKeyScopeRegistry } from "../core/services";
import { apiKeyRoutes } from "./api-keys";
import { AuthService, type AuthSession } from "./auth.service";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { organization } from "better-auth/plugins";
import { apiKeyPermissions, personalApiKeyPlugins } from "./api-key-policy";
import { buildAuth } from "./auth";
import { keyBoundaryPlugin } from "./key-boundary";
import { mobileAuth } from "./mobile-auth";

const ORIGIN = "http://localhost:5002";
const PASSWORD = "Podokit3e-Str0ng!pw";
const STATE = "s".repeat(43);
const CHALLENGE = "c".repeat(43);

/** The real routers of the phone sign-in and the key plugins on an in-memory database. */
async function stack(withBoundary: boolean) {
  const db: Record<string, Array<Record<string, unknown>>> = {};
  const options = {
    baseURL: ORIGIN,
    secret: "key-boundary-test-secret-0123456789abcdef",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [
      mobileAuth(),
      organization(),
      ...personalApiKeyPlugins({ keysEnabled: async () => true }),
      ...(withBoundary ? [keyBoundaryPlugin()] : []),
    ],
  };
  for (const table of Object.values(getAuthTables(options))) db[table.modelName] = [];
  const auth = betterAuth(options);
  const signedUp = (await auth.api.signUpEmail({ body: { email: "boundary@example.com", password: PASSWORD, name: "B" } })) as { user: { id: string } };
  const api = auth.api as unknown as { createApiKey(options: { body: Record<string, unknown> }): Promise<{ key: string }> };
  const keyOf = async (tier: "read" | "write" | "admin"): Promise<string> =>
    (await api.createApiKey({ body: { name: tier, userId: signedUp.user.id, permissions: apiKeyPermissions(tier, []), metadata: { organizationId: null } } })).key;
  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
    auth.handler(new Request(`${ORIGIN}/api/auth${path}`, {
      method,
      headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const cookie = async (): Promise<string> => {
    const response = await call("POST", "/sign-in/email", {}, { email: "boundary@example.com", password: PASSWORD });
    return response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  };
  return { keyOf, call, cookie };
}

const authorize = { client_id: "pdmux-ios", state: STATE, code_challenge: CHALLENGE };

describe("an API key on the auth router", () => {
  test("[TC-PDMCP-161] a write or admin key cannot trade itself for a session through the phone sign-in", async () => {
    // The defect this guards: without the boundary the same request is answered with a code.
    const open = await stack(false);
    expect((await open.call("POST", "/mobile/authorize", { "x-api-key": await open.keyOf("write") }, authorize)).status).toBe(200);
    const { keyOf, call } = await stack(true);
    for (const tier of ["write", "admin"] as const) {
      const key = await keyOf(tier);
      const response = await call("POST", "/mobile/authorize", { "x-api-key": key }, authorize);
      expect({ tier, status: response.status }).toEqual({ tier, status: 403 });
      expect(await response.json()).toMatchObject({ code: "API_KEY_FORBIDDEN", details: { reason: "account-management" } });
      // The exchange has nothing to take: no grant was written for a key.
      const exchange = await call("POST", "/mobile/token", {}, { client_id: "pdmux-ios", state: STATE, code: CHALLENGE, code_verifier: "v".repeat(43) });
      expect(exchange.status).toBe(401);
    }
  });

  test("[TC-PDMCP-162] a write or admin key cannot make, change or delete a key, nor hand a session over", async () => {
    const { keyOf, call } = await stack(true);
    for (const tier of ["write", "admin"] as const) {
      const key = await keyOf(tier);
      for (const [method, path, body] of [
        ["POST", "/api-key/create", { name: "minted" }],
        ["POST", "/api-key/update", { keyId: "x", name: "renamed" }],
        ["POST", "/api-key/delete", { keyId: "x" }],
        ["GET", "/api-key/list", undefined],
        ["POST", "/sign-in/email", { email: "boundary@example.com", password: PASSWORD }],
        ["GET", "/list-sessions", undefined],
        ["POST", "/revoke-session", { token: "x" }],
      ] as const) {
        const response = await call(method, path, { "x-api-key": key }, body);
        expect({ tier, path, status: response.status }).toEqual({ tier, path, status: 403 });
      }
    }
  });

  test("[TC-PDMCP-163] a key still asks who it is, and a person's own session still signs in on the phone", async () => {
    const { keyOf, call, cookie } = await stack(true);
    const key = await keyOf("read");
    const who = await call("GET", "/get-session", { "x-api-key": key });
    expect(who.status).toBe(200);
    expect(JSON.stringify(await who.json())).toContain("boundary@example.com");
    const own = await call("POST", "/mobile/authorize", { cookie: await cookie() }, authorize);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ state: STATE });
  });
});

describe("the account's key routes, with the real session rule", () => {
  /** `requireInteractiveSession` itself, over a session the caller names; the routes are the product's own. */
  function routes(tier: "write" | "admin" | null): { handle(request: Request): Response | Promise<Response>; keys: { created: number; removed: number } } {
    const session = { user: { id: "u-1", role: "admin" }, session: {}, ...(tier ? { apiKey: { keyId: "k-1", name: null, userId: "u-1", tier, scopes: [], organizationId: null } } : {}) } as AuthSession;
    const real = Object.create(AuthService.prototype) as AuthService;
    real.requireSession = async () => session;
    const keys = { created: 0, removed: 0 };
    const repo = {
      list: async () => [],
      find: async () => ({ id: "key-1", referenceId: "u-1", name: "x", enabled: true, createdAt: new Date(), expiresAt: null, start: "pdk_", permissions: "{}", metadata: "{}" }),
      create: async () => { keys.created += 1; throw new Error("must not be reached"); },
      remove: async () => { keys.removed += 1; },
    };
    const app = new Elysia()
      .onError(({ error, set }) => { set.status = (error as { statusCode?: number }).statusCode ?? 500; return { code: (error as { code?: string }).code ?? "ERR" }; })
      .use(apiKeyRoutes({ auth: real, enabled: async () => true, scopes: new ApiKeyScopeRegistry(), keys: repo as never }) as never);
    return { handle: (request) => app.handle(request), keys };
  }

  test("[TC-PDMCP-162] a write key and an admin key are refused when they create or revoke a key, and the repository is never reached", async () => {
    for (const tier of ["write", "admin"] as const) {
      const app = routes(tier);
      const created = await app.handle(new Request("http://localhost/account/api-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "minted", tier: "read" }) }));
      expect({ tier, status: created.status, body: await created.json() }).toEqual({ tier, status: 403, body: { code: "API_KEY_FORBIDDEN" } });
      const removed = await app.handle(new Request("http://localhost/account/api-keys/key-1", { method: "DELETE" }));
      expect({ tier, status: removed.status }).toEqual({ tier, status: 403 });
      expect(app.keys).toEqual({ created: 0, removed: 0 });
    }
    // A person is not refused by the rule: the delete reaches the repository.
    const person = routes(null);
    expect((await person.handle(new Request("http://localhost/account/api-keys/key-1", { method: "DELETE" }))).status).toBe(204);
    expect(person.keys.removed).toBe(1);
  });
});

describe("[TC-PDFLOW-604] the auth the server builds", () => {
  test("holds the key boundary, before the audit plugin", () => {
    const ids = (buildAuth(envAuthConfig()).options.plugins as Array<{ id: string }>).map((plugin) => plugin.id);
    expect(ids).toContain("pdmux-key-boundary");
    expect(ids.indexOf("pdmux-key-boundary")).toBeLessThan(ids.indexOf("podokit-audit"));
  });
});
