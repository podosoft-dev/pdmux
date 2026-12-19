import { beforeAll, describe, expect, test } from "bun:test";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { admin, bearer } from "better-auth/plugins";
import { AccessPolicy, type RequestIdentity } from "../core/services";
import type { SettingsService } from "../settings/settings.service";
import {
  API_KEY_TIERS,
  apiKeyPermissions,
  contextApiKeyStore,
  personalApiKeyPlugins,
  resolveApiKey,
  type ApiKeyAuthContext,
  type ApiKeyTier,
} from "./api-key-policy";
import { AuthService, createRequestIdentity, type AuthSession } from "./auth.service";

// Other modules ask the identity whether a person or a personal API key made a
// request (the notifier refuses keys on routes only a person may use). This runs
// real keys of every tier and a real session through Better Auth with the app's
// key and bearer plugins, and sends each key every way a client could: whenever
// the identity resolves a user from a key, it must say "api-key". With the admin
// plugin (the admin-dashboard module adds it), a session an administrator opened
// to act as someone must say "impersonated", never "session".

const BASE_URL = "http://localhost:5002";
const PASSWORD = "Podokit3e-Str0ng!pw";

type Auth = ReturnType<typeof betterAuth>;

let auth: Auth;
let identity: RequestIdentity;
let ownerId = "";
let cookie = "";
let bearerToken = "";
let adminId = "";
let adminCookie = "";
const keys = new Map<ApiKeyTier, string>();

beforeAll(async () => {
  const db: Record<string, unknown[]> = {};
  const options: BetterAuthOptions = {
    baseURL: BASE_URL,
    secret: "request-credential-test-secret-0123456789",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    plugins: [
      ...personalApiKeyPlugins({ keysEnabled: async () => true }),
      bearer({ requireSignature: true }),
      admin({ defaultRole: "user", adminRoles: ["admin"] }),
    ],
  };
  for (const table of Object.values(getAuthTables(options))) db[table.modelName] = [];
  auth = betterAuth(options);

  const signUp = await auth.handler(new Request(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE_URL },
    body: JSON.stringify({ email: "person@example.com", password: PASSWORD, name: "Person" }),
  }));
  expect(signUp.status).toBe(200);
  cookie = cookiesOf(signUp);
  bearerToken = signUp.headers.get("set-auth-token") ?? "";
  expect(bearerToken).not.toBe("");
  ownerId = ((await signUp.json()) as { user: { id: string } }).user.id;

  const adminSignUp = await auth.handler(new Request(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE_URL },
    body: JSON.stringify({ email: "admin@example.com", password: PASSWORD, name: "Administrator" }),
  }));
  expect(adminSignUp.status).toBe(200);
  adminCookie = cookiesOf(adminSignUp);
  adminId = ((await adminSignUp.json()) as { user: { id: string } }).user.id;
  // The test's own in-memory store: make the second account an administrator.
  const adminRow = (db.user as Array<{ id: string; role?: string }>).find((row) => row.id === adminId);
  if (!adminRow) throw new Error("the administrator was not stored");
  adminRow.role = "admin";

  const api = auth.api as unknown as { createApiKey(options: { body: Record<string, unknown> }): Promise<{ key: string }> };
  for (const tier of API_KEY_TIERS) {
    const { key } = await api.createApiKey({
      body: { name: tier, userId: ownerId, permissions: apiKeyPermissions(tier, []), metadata: { organizationId: null } },
    });
    keys.set(tier, key);
  }

  const context = (await auth.$context) as unknown as ApiKeyAuthContext;
  const service = new AuthService({ getBool: () => false } as unknown as SettingsService, new AccessPolicy(), {
    resolveSession: async (headers) => (await auth.api.getSession({ headers })) as AuthSession | null,
    resolveApiKey: (plaintext) => resolveApiKey(contextApiKeyStore(context, async () => true), plaintext),
  });
  identity = createRequestIdentity(service, async () => true);
});

/** The cookies a Better Auth response sets, as a request's Cookie header. */
function cookiesOf(response: Response): string {
  return response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
}

function request(method: string, headers: Record<string, string>): Request {
  return new Request(`${BASE_URL}/notify/telegram/link`, { method, headers });
}

/** Every way a client could hand the API a personal key. */
function transports(key: string): Array<[string, Record<string, string>]> {
  return [
    ["x-api-key", { "x-api-key": key }],
    ["X-API-Key, padded", { "X-API-Key": `  ${key}  ` }],
    ["Authorization: Bearer", { authorization: `Bearer ${key}` }],
    ["session cookie", { cookie: `better-auth.session_token=${key}` }],
    ["key header beside a session cookie", { "x-api-key": key, cookie: "" }],
  ];
}

/** userId, then credential, or the refusal code when the identity rejects the request. */
async function seen(method: string, headers: Record<string, string>): Promise<{ userId?: string; credential?: string; refused?: string }> {
  try {
    const target = request(method, headers);
    return { userId: await identity.userId(target), credential: await identity.credential?.(target) };
  } catch (error) {
    return { refused: (error as { code?: string }).code ?? "unknown" };
  }
}

describe("the identity says how a request signed in", () => {
  test("a signed-in person is a session, by cookie and by bearer token", async () => {
    expect(await seen("POST", { cookie })).toEqual({ userId: ownerId, credential: "session" });
    expect(await seen("POST", { authorization: `Bearer ${bearerToken}` })).toEqual({ userId: ownerId, credential: "session" });
    expect(await seen("POST", {})).toEqual({ userId: undefined, credential: undefined });
  });

  test.each([...API_KEY_TIERS])("a %s key is an API key whichever way it arrives", async (tier) => {
    const key = keys.get(tier) ?? "";
    expect(key).not.toBe("");
    for (const method of ["GET", "POST", "DELETE"]) {
      for (const [, headers] of transports(key)) {
        const withCookie = "cookie" in headers && headers.cookie === "" ? { ...headers, cookie } : headers;
        const result = await seen(method, withCookie);
        // Resolved as the key's user: it must say so. Refused or anonymous: nothing to say.
        if (result.userId !== undefined) expect(result).toEqual({ userId: ownerId, credential: "api-key" });
        else if (result.refused === undefined) expect(result).toEqual({ userId: undefined, credential: undefined });
        else expect(result.refused).toBe("API_KEY_FORBIDDEN");
      }
    }
    // Not vacuous: the X-API-Key header does resolve the key's user on a read.
    expect(await seen("GET", { "x-api-key": key })).toEqual({ userId: ownerId, credential: "api-key" });
    expect(await seen("GET", { "x-api-key": key, cookie })).toEqual({ userId: ownerId, credential: "api-key" });
  });
});

describe("an administrator acting as someone is not that person", () => {
  test("the impersonated session says so; both people's own sessions are sessions", async () => {
    const started = await auth.handler(new Request(`${BASE_URL}/api/auth/admin/impersonate-user`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, cookie: adminCookie },
      body: JSON.stringify({ userId: ownerId }),
    }));
    expect(started.status).toBe(200);
    // Only the new session's cookie. The response first clears the administrator's
    // session cookie, then sets the new one; the administrator's own session moves
    // to another cookie.
    const sessionCookie = started.headers.getSetCookie().map((line) => line.split(";")[0])
      .filter((pair) => pair.startsWith("better-auth.session_token=") && pair !== "better-auth.session_token=")
      .at(-1);
    expect(sessionCookie).toBeDefined();
    const startedBearer = started.headers.get("set-auth-token") ?? "";
    expect(startedBearer).not.toBe("");

    for (const method of ["GET", "POST", "DELETE"]) {
      expect(await seen(method, { cookie: sessionCookie ?? "" })).toEqual({ userId: ownerId, credential: "impersonated" });
      expect(await seen(method, { authorization: `Bearer ${startedBearer}` }))
        .toEqual({ userId: ownerId, credential: "impersonated" });
    }
    // The administrator's own session, and the person's own session, still sign in as themselves.
    expect(await seen("POST", { cookie: adminCookie })).toEqual({ userId: adminId, credential: "session" });
    expect(await seen("POST", { cookie })).toEqual({ userId: ownerId, credential: "session" });
    expect(await seen("POST", { authorization: `Bearer ${bearerToken}` })).toEqual({ userId: ownerId, credential: "session" });
  });
});
