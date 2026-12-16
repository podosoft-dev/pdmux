import { describe, expect, test } from "bun:test";
import { API_KEY_PREFIX, AppException } from "@podosoft/podokit-contracts";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { organization } from "better-auth/plugins";
import { Elysia } from "elysia";
import { ApiKeyScopeRegistry } from "../core/services";
import {
  apiKeyPermissions,
  contextApiKeyStore,
  personalApiKeyPlugins,
  resolveApiKey,
  type ApiKeyAuthContext,
  type ApiKeyRecord,
} from "./api-key-policy";
import { apiKeyRoutes, verifyApiKey, type ApiKeyRepository, type NewApiKey } from "./api-keys";
import type { AuthService, AuthSession } from "./auth.service";

type Auth = Pick<AuthService, "requireSession" | "requireInteractiveSession">;

// Callers describe themselves with test headers: x-test-user names the user,
// x-test-role their role, x-test-org the session's active organization, and
// x-test-api-key marks a request authenticated by an API key of that organization.
const auth: Auth = {
  requireSession: async (request) => sessionOf(request),
  requireInteractiveSession: async (request) => {
    if (request.headers.has("x-test-api-key")) {
      throw new AppException("API_KEY_FORBIDDEN", "API keys cannot manage keys.", 403, { reason: "account-management" });
    }
    return sessionOf(request);
  },
};

function sessionOf(request: Request): AuthSession {
  const user = request.headers.get("x-test-user");
  if (!user) throw new AppException("AUTH_REQUIRED", "Authentication is required", 401);
  return {
    user: { id: user, role: request.headers.get("x-test-role") ?? "user" },
    session: { id: `session-${user}`, activeOrganizationId: request.headers.get("x-test-org") },
    ...(request.headers.has("x-test-api-key")
      ? { apiKey: { keyId: "key", name: null, userId: user, tier: "read", scopes: [], organizationId: request.headers.get("x-test-org") } }
      : {}),
  };
}

function memoryKeys(): ApiKeyRepository & { created: NewApiKey[]; rows: ApiKeyRecord[] } {
  const rows: ApiKeyRecord[] = [];
  const created: NewApiKey[] = [];
  return {
    rows,
    created,
    list: async (userId) => rows.filter((row) => row.referenceId === userId),
    find: async (id) => rows.find((row) => row.id === id) ?? null,
    create: async (key) => {
      created.push(key);
      const row: ApiKeyRecord = {
        id: `key-${rows.length + 1}`,
        name: key.name,
        start: `${API_KEY_PREFIX}abcdef`,
        referenceId: key.userId,
        enabled: true,
        createdAt: new Date("2030-01-01T00:00:00.000Z"),
        expiresAt: key.expiresIn ? new Date(Date.parse("2030-01-01T00:00:00.000Z") + key.expiresIn * 1000) : null,
        permissions: JSON.stringify(key.permissions),
        metadata: JSON.stringify(key.metadata),
      };
      rows.push(row);
      return { ...row, key: `${API_KEY_PREFIX}${"s".repeat(64)}` };
    },
    remove: async (id) => {
      rows.splice(rows.findIndex((row) => row.id === id), 1);
    },
  };
}

function start(options: { enabled?: boolean } = {}) {
  const scopes = new ApiKeyScopeRegistry();
  scopes.register({ id: "workflow:approve", labelKey: "scopes.workflowApprove", adminOnly: false });
  scopes.register({ id: "workflow:admin", labelKey: "scopes.workflowAdmin", adminOnly: true });
  const keys = memoryKeys();
  const app = new Elysia()
    .onError(({ code, error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { code: error.code, details: error.details };
      }
      if (code === "VALIDATION") {
        set.status = 400;
        return { code: "VALIDATION_ERROR" };
      }
      return undefined;
    })
    .use(apiKeyRoutes({ auth, enabled: async () => options.enabled ?? true, scopes, keys }));

  async function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
    const request = new Headers(headers);
    if (body !== undefined) request.set("content-type", "application/json");
    return app.handle(new Request(`http://localhost${path}`, {
      method,
      headers: request,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  }

  return { send, keys };
}

const user = { "x-test-user": "user-1" };
const admin = { "x-test-user": "admin-1", "x-test-role": "admin" };

describe("personal API key routes", () => {
  test("lists the registered scopes", async () => {
    const { send } = start();
    const response = await send("GET", "/account/api-key-scopes", user);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { id: "workflow:approve", labelKey: "scopes.workflowApprove", adminOnly: false },
      { id: "workflow:admin", labelKey: "scopes.workflowAdmin", adminOnly: true },
    ]);
  });

  test("creates a key with the tier and scopes the server sets, and returns the key once", async () => {
    const { send, keys } = start();
    const response = await send("POST", "/account/api-keys", { ...user, "x-test-org": "org-1" }, {
      name: "ci",
      tier: "write",
      scopes: ["workflow:approve"],
      expiresInDays: 30,
      // Not part of the request: the server decides access.
      permissions: { access: ["admin"], scopes: ["workflow:admin"] },
      metadata: { organizationId: "someone-elses" },
    });
    expect(response.status).toBe(201);
    const created = (await response.json()) as Record<string, unknown>;
    expect(created).toMatchObject({
      name: "ci",
      tier: "write",
      scopes: ["workflow:approve"],
      organizationId: "org-1",
    });
    expect(String(created.key).startsWith(API_KEY_PREFIX)).toBe(true);
    expect(keys.created).toEqual([{
      name: "ci",
      userId: "user-1",
      permissions: { access: ["write"], scopes: ["workflow:approve"] },
      metadata: { organizationId: "org-1" },
      expiresIn: 30 * 24 * 60 * 60,
    }]);

    const listed = (await (await send("GET", "/account/api-keys", user)).json()) as Array<Record<string, unknown>>;
    expect(listed).toEqual([expect.objectContaining({ id: created.id, tier: "write", scopes: ["workflow:approve"] })]);
    expect(JSON.stringify(listed)).not.toContain(String(created.key));
  });

  test("records no organization for a session without one", async () => {
    const { send, keys } = start();
    expect((await send("POST", "/account/api-keys", user, { name: "personal", tier: "read" })).status).toBe(201);
    expect(keys.created[0]?.metadata).toEqual({ organizationId: null });
  });

  test("a key made in an organization lists only the keys of that organization", async () => {
    const { send } = start();
    for (const [name, headers] of [["one", { "x-test-org": "org-1" }], ["two", { "x-test-org": "org-2" }], ["none", {}]] as const) {
      expect((await send("POST", "/account/api-keys", { ...user, ...headers }, { name, tier: "read" })).status).toBe(201);
    }
    const names = async (headers: Record<string, string>): Promise<unknown[]> =>
      ((await (await send("GET", "/account/api-keys", { ...user, ...headers })).json()) as Array<{ name: string }>).map(({ name }) => name).sort();
    expect(await names({ "x-test-api-key": "1", "x-test-org": "org-1" })).toEqual(["one"]);
    expect(await names({ "x-test-api-key": "1" })).toEqual(["none", "one", "two"]);
    expect(await names({ "x-test-org": "org-1" })).toEqual(["none", "one", "two"]);
  });

  test("a key cannot create or revoke a key", async () => {
    const { send, keys } = start();
    const created = await send("POST", "/account/api-keys", { ...admin, "x-test-api-key": "1" }, { name: "minted", tier: "read" });
    expect(created.status).toBe(403);
    expect(await created.json()).toMatchObject({ code: "API_KEY_FORBIDDEN" });
    expect(keys.created).toEqual([]);

    await send("POST", "/account/api-keys", admin, { name: "mine", tier: "read" });
    const removed = await send("DELETE", "/account/api-keys/key-1", { ...admin, "x-test-api-key": "1" });
    expect(removed.status).toBe(403);
    expect(keys.rows).toHaveLength(1);
  });

  test("only an administrator can grant the admin tier or an adminOnly scope", async () => {
    const { send, keys } = start();
    expect(await (await send("POST", "/account/api-keys", user, { name: "a", tier: "admin" })).json())
      .toMatchObject({ code: "ADMIN_REQUIRED" });
    expect(await (await send("POST", "/account/api-keys", user, { name: "a", tier: "write", scopes: ["workflow:admin"] })).json())
      .toMatchObject({ code: "ADMIN_REQUIRED" });
    expect(keys.created).toEqual([]);

    expect((await send("POST", "/account/api-keys", admin, { name: "a", tier: "admin", scopes: ["workflow:admin"] })).status).toBe(201);
  });

  test("rejects an unknown scope, an unknown tier, and a bad lifetime", async () => {
    const { send, keys } = start();
    const unknown = await send("POST", "/account/api-keys", user, { name: "a", tier: "read", scopes: ["nope"] });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ code: "API_KEY_SCOPE_UNKNOWN" });
    expect((await send("POST", "/account/api-keys", user, { name: "a", tier: "owner" })).status).toBe(400);
    expect((await send("POST", "/account/api-keys", user, { name: "a", tier: "read", expiresInDays: 0 })).status).toBe(400);
    expect((await send("POST", "/account/api-keys", user, { name: "", tier: "read" })).status).toBe(400);
    expect(keys.created).toEqual([]);
  });

  test("revokes only the caller's own keys", async () => {
    const { send, keys } = start();
    await send("POST", "/account/api-keys", admin, { name: "theirs", tier: "read" });
    const foreign = await send("DELETE", "/account/api-keys/key-1", user);
    expect(foreign.status).toBe(404);
    expect(keys.rows).toHaveLength(1);
    expect((await send("DELETE", "/account/api-keys/key-1", admin)).status).toBe(204);
    expect(keys.rows).toEqual([]);
  });

  test("answers 404 while API keys are turned off", async () => {
    const { send } = start({ enabled: false });
    expect((await send("GET", "/account/api-keys", user)).status).toBe(404);
    expect((await send("POST", "/account/api-keys", user, { name: "a", tier: "read" })).status).toBe(404);
  });
});

describe("verifyApiKey", () => {
  // Keys issued by Better Auth's apiKey plugin on an in-memory database, read
  // back through the same store and checks the app uses.
  async function issued() {
    const db: Record<string, Array<Record<string, unknown>>> = {};
    const options = {
      baseURL: "http://localhost:5002",
      secret: "verify-api-key-test-secret-0123456789abcdef",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      plugins: [organization(), ...personalApiKeyPlugins({ keysEnabled: async () => true })],
    };
    for (const table of Object.values(getAuthTables(options))) db[table.modelName] = [];
    const auth = betterAuth(options);
    const signUp = (await auth.api.signUpEmail({
      body: { email: "verify@example.com", password: "Podokit3e-Str0ng!pw", name: "Verify" },
    })) as { user: { id: string } };
    const api = auth.api as unknown as { createApiKey(options: { body: Record<string, unknown> }): Promise<{ key: string }> };
    const issue = async (metadata: Record<string, unknown> = { organizationId: null }) =>
      (await api.createApiKey({
        body: { name: "agent", userId: signUp.user.id, permissions: apiKeyPermissions("write", ["workflow:approve"]), metadata },
      })).key;
    const context = (await auth.$context) as unknown as ApiKeyAuthContext;
    const resolver = (plaintext: string) => resolveApiKey(contextApiKeyStore(context, async () => true), plaintext);
    return { db, issue, resolver, userId: signUp.user.id };
  }

  test("returns who a valid key stands for", async () => {
    const { issue, resolver, userId } = await issued();
    expect(await verifyApiKey(await issue(), resolver)).toEqual({
      keyId: expect.any(String),
      name: "agent",
      userId,
      tier: "write",
      scopes: ["workflow:approve"],
      organizationId: null,
    });
  });

  test("returns null for an expired, disabled, or unknown key", async () => {
    const { db, issue, resolver } = await issued();
    const expired = await issue();
    const disabled = await issue();
    const [first, second] = db.apikey ?? [];
    if (first) first.expiresAt = new Date(Date.now() - 1000);
    if (second) second.enabled = false;
    expect(await verifyApiKey(expired, resolver)).toBeNull();
    expect(await verifyApiKey(disabled, resolver)).toBeNull();
    expect(await verifyApiKey(`${API_KEY_PREFIX}${"u".repeat(64)}`, resolver)).toBeNull();
    expect(await verifyApiKey("not-a-personal-key", resolver)).toBeNull();
  });

  test("throws API_KEY_FORBIDDEN when the user is no longer in the key's organization", async () => {
    const { issue, resolver } = await issued();
    const key = await issue({ organizationId: "org-gone" });
    await expect(verifyApiKey(key, resolver)).rejects.toMatchObject({
      code: "API_KEY_FORBIDDEN",
      statusCode: 403,
      details: { reason: "organization" },
    });
  });
});
