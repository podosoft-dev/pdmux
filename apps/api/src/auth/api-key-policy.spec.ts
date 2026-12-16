import { describe, expect, test } from "bun:test";
import { API_KEY_FORBIDDEN, API_KEY_INVALID, API_KEY_PREFIX } from "@podosoft/podokit-contracts";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { admin, organization } from "better-auth/plugins";
import { envAuthConfig } from "@podosoft/podokit-auth";
import {
  apiKeyDeniedAuthPath,
  apiKeyPermissions,
  apiKeyRefusal,
  identityFromRecord,
  personalApiKeyPlugins,
  presentedApiKey,
  resolveApiKey,
  staysInOrganization,
  type ApiKeyIdentity,
  type ApiKeyRecord,
  type ApiKeyResolution,
  type ApiKeyStore,
  type ApiKeyUser,
} from "./api-key-policy";
import { buildAuth } from "./auth";

const BASE_URL = "http://localhost:5002";
const PASSWORD = "Podokit3e-Str0ng!pw";

function identity(overrides: Partial<ApiKeyIdentity> = {}): ApiKeyIdentity {
  return { keyId: "key-1", name: "ci", userId: "user-1", tier: "write", scopes: [], organizationId: null, ...overrides };
}

describe("the API key boundary", () => {
  test("reads only personal keys from X-API-Key", () => {
    expect(presentedApiKey(new Headers({ "x-api-key": `${API_KEY_PREFIX}abc` }))).toBe(`${API_KEY_PREFIX}abc`);
    // A static key of the api-key-auth module is not ours to read.
    expect(presentedApiKey(new Headers({ "x-api-key": "static-service-key" }))).toBeNull();
    expect(presentedApiKey(new Headers())).toBeNull();
  });

  test("a read key may only read", () => {
    const read = identity({ tier: "read" });
    for (const method of ["GET", "HEAD", "OPTIONS"]) expect(apiKeyRefusal(read, { method })).toBeNull();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(apiKeyRefusal(read, { method })).toBe("read-only");
    expect(apiKeyRefusal(identity({ tier: "write" }), { method: "DELETE" })).toBeNull();
  });

  test("Better Auth's admin endpoints need an admin key", () => {
    expect(apiKeyRefusal(identity({ tier: "write" }), { method: "GET", authPath: "/admin/list-users" })).toBe("admin-tier");
    expect(apiKeyRefusal(identity({ tier: "admin" }), { method: "GET", authPath: "/admin/list-users" })).toBeNull();
  });

  test("no tier may manage keys, credentials, or sessions, or read session tokens", () => {
    for (const path of [
      "/api-key/create", "/api-key/update", "/api-key/delete", "/change-password", "/change-email",
      "/two-factor/enable", "/two-factor/disable", "/revoke-session", "/revoke-other-sessions", "/delete-user",
      "/admin/impersonate-user", "/list-sessions", "/admin/list-user-sessions", "/organization/set-active",
    ]) {
      expect(apiKeyDeniedAuthPath(path)).toBe(true);
      expect(apiKeyRefusal(identity({ tier: "admin" }), { method: "POST", authPath: path })).toBe("account-management");
    }
    expect(apiKeyDeniedAuthPath("/api-key/list")).toBe(false);
    expect(apiKeyDeniedAuthPath("/update-user")).toBe(false);
  });

  test("a stored key needs exactly one known tier", () => {
    const record: ApiKeyRecord = { id: "k", referenceId: "u", permissions: JSON.stringify(apiKeyPermissions("read", ["a", "a"])) };
    expect(identityFromRecord(record)).toEqual({ keyId: "k", name: null, userId: "u", tier: "read", scopes: ["a"], organizationId: null });
    expect(identityFromRecord({ ...record, permissions: { access: ["read", "admin"] } })).toBeNull();
    expect(identityFromRecord({ ...record, permissions: { access: ["owner"] } })).toBeNull();
    expect(identityFromRecord({ ...record, permissions: null })).toBeNull();
  });
});

describe("staysInOrganization", () => {
  const bound: ApiKeyIdentity = { keyId: "k", name: null, userId: "u", tier: "write", scopes: [], organizationId: "org-1" };

  test("looks each distinct reference up once and stops at the first foreign one", async () => {
    const looked: string[] = [];
    const store: Pick<ApiKeyStore, "organizationIdOf"> = {
      organizationIdOf: async ({ value }) => {
        looked.push(value);
        return value.startsWith("own") ? "org-1" : null;
      },
    };
    const path = "/organization/invite-member";
    expect(await staysInOrganization(store, bound, { path, body: { teamId: Array(1000).fill("own-1") } })).toBe(true);
    expect(looked).toEqual(["own-1"]);
    looked.length = 0;
    expect(await staysInOrganization(store, bound, { path, body: { teamId: ["own-1", "gone", "own-2"] } })).toBe(false);
    expect(looked).toEqual(["own-1", "gone"]);
  });
});

describe("resolveApiKey", () => {
  const now = new Date("2030-01-01T00:00:00.000Z");
  const plaintext = `${API_KEY_PREFIX}${"x".repeat(64)}`;

  function store(options: {
    record?: Partial<ApiKeyRecord> | null;
    user?: Partial<ApiKeyUser> | null;
    member?: boolean;
    enabled?: boolean;
  } = {}): ApiKeyStore & { touched: string[] } {
    const touched: string[] = [];
    const record = options.record === null
      ? null
      : { id: "key-1", name: "ci", referenceId: "user-1", permissions: apiKeyPermissions("write", []), ...options.record };
    return {
      touched,
      keysEnabled: async () => options.enabled ?? true,
      findKey: async () => record,
      findUser: async () => (options.user === null ? null : { id: "user-1", ...options.user }),
      isMember: async () => options.member ?? true,
      organizationIdOf: async () => null,
      touch: async (keyId) => {
        touched.push(keyId);
      },
    };
  }

  test("returns the key's identity and records when it was used", async () => {
    const keys = store({ record: { metadata: { organizationId: "org-1" } } });
    const result = await resolveApiKey(keys, plaintext, now);
    expect(result).toMatchObject({ ok: true, identity: { keyId: "key-1", tier: "write", organizationId: "org-1" } });
    expect(keys.touched).toEqual(["key-1"]);
  });

  test("refuses an expired, disabled, unknown, or tierless key, and any key while keys are off", async () => {
    const invalid: ApiKeyResolution = { ok: false, status: 401 };
    expect(await resolveApiKey(store({ record: { expiresAt: new Date(now.getTime() - 1) } }), plaintext, now)).toEqual(invalid);
    expect(await resolveApiKey(store({ record: { enabled: false } }), plaintext, now)).toEqual(invalid);
    expect(await resolveApiKey(store({ record: null }), plaintext, now)).toEqual(invalid);
    expect(await resolveApiKey(store({ record: { permissions: null } }), plaintext, now)).toEqual(invalid);
    expect(await resolveApiKey(store({ enabled: false }), plaintext, now)).toEqual(invalid);
    expect(await resolveApiKey(store({ user: null }), plaintext, now)).toEqual(invalid);
  });

  test("refuses a banned or unapproved account", async () => {
    const unavailable: ApiKeyResolution = { ok: false, status: 403, reason: "account-unavailable" };
    expect(await resolveApiKey(store({ user: { banned: true } }), plaintext, now)).toEqual(unavailable);
    expect(await resolveApiKey(store({ user: { signupApproved: false } }), plaintext, now)).toEqual(unavailable);
    const lapsed = { banned: true, banExpires: new Date(now.getTime() - 1) };
    expect(await resolveApiKey(store({ user: lapsed }), plaintext, now)).toMatchObject({ ok: true });
  });

  test("refuses a key made in an organization the user has left", async () => {
    const keys = store({ record: { metadata: { organizationId: "org-1" } }, member: false });
    expect(await resolveApiKey(keys, plaintext, now)).toEqual({ ok: false, status: 403, reason: "organization" });
    // A key made outside any organization does not depend on a membership.
    expect(await resolveApiKey(store({ member: false }), plaintext, now)).toMatchObject({ ok: true });
  });
});

type Row = Record<string, unknown>;

// Better Auth with PodoKit's personal key plugins, on an in-memory database.
function startAuth() {
  const db: Record<string, Row[]> = {};
  let keysEnabled = true;
  const options = {
    baseURL: BASE_URL,
    secret: "api-key-policy-test-secret-0123456789abcdef",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [
      admin(),
      organization({
        teams: { enabled: true, defaultTeam: { enabled: false } },
        schema: { organization: { additionalFields: { parentOrganizationId: { type: "string", required: false, input: true } } } },
      }),
      ...personalApiKeyPlugins({ keysEnabled: async () => keysEnabled }),
    ],
  };
  for (const table of Object.values(getAuthTables(options))) db[table.modelName] = [];
  const auth = betterAuth(options);

  async function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
    const request = new Headers({ ...headers, origin: BASE_URL });
    if (body !== undefined) request.set("content-type", "application/json");
    return auth.handler(new Request(`${BASE_URL}/api/auth${path}`, {
      method,
      headers: request,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  }

  async function signUp(email: string): Promise<{ id: string; cookie: string }> {
    const response = await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "Key" }, asResponse: true });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    const { user } = (await response.json()) as { user: { id: string } };
    return { id: user.id, cookie };
  }

  // Issued the way POST /account/api-keys issues it: a server call that sets access.
  async function issue(userId: string, tier: "read" | "write" | "admin", organizationId: string | null = null): Promise<string> {
    const api = auth.api as unknown as {
      createApiKey(options: { body: Record<string, unknown> }): Promise<{ key: string }>;
    };
    const created = await api.createApiKey({
      body: { name: tier, userId, permissions: apiKeyPermissions(tier, []), metadata: { organizationId } },
    });
    return created.key;
  }

  function setRole(userId: string, role: string): void {
    const row = db.user?.find((user) => user.id === userId);
    if (row) row.role = role;
  }

  return {
    auth,
    db,
    send,
    signUp,
    issue,
    setRole,
    turnKeysOff: () => {
      keysEnabled = false;
    },
  };
}

async function errorOf(response: Response): Promise<{ status: number; code?: string; reason?: string }> {
  const body = (await response.json().catch(() => ({}))) as { code?: string; details?: { reason?: string } };
  return { status: response.status, code: body.code, reason: body.details?.reason };
}

describe("a personal API key on /api/auth", () => {
  test("authenticates as its user, with the key on the session", async () => {
    const { send, signUp, issue } = startAuth();
    const user = await signUp("reader@example.com");
    const key = await issue(user.id, "read");
    expect(key.startsWith(API_KEY_PREFIX)).toBe(true);

    const response = await send("GET", "/get-session", { "x-api-key": key });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { user: { id: string }; session: Row };
    expect(body.user.id).toBe(user.id);
    expect(body.session).toMatchObject({ activeOrganizationId: null, apiKey: { tier: "read", name: "read", scopes: [] } });
  });

  test("a read key cannot write; a write key can", async () => {
    const { send, signUp, issue } = startAuth();
    const user = await signUp("writer@example.com");
    const read = await issue(user.id, "read");
    const write = await issue(user.id, "write");

    expect(await errorOf(await send("POST", "/update-user", { "x-api-key": read }, { name: "Changed" })))
      .toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "read-only" });
    expect((await send("POST", "/update-user", { "x-api-key": write }, { name: "Changed" })).status).toBe(200);
  });

  test("no key can mint a key or change the password, whatever its tier", async () => {
    const { send, signUp, issue, setRole } = startAuth();
    const user = await signUp("owner@example.com");
    setRole(user.id, "admin");
    const key = await issue(user.id, "admin");

    expect(await errorOf(await send("POST", "/api-key/create", { "x-api-key": key }, { name: "minted" })))
      .toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "account-management" });
    expect(await errorOf(await send("POST", "/change-password", { "x-api-key": key }, {
      currentPassword: PASSWORD,
      newPassword: "Another-Str0ng!pw",
    }))).toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "account-management" });
    expect(await errorOf(await send("GET", "/list-sessions", { "x-api-key": key })))
      .toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "account-management" });
  });

  test("access is set only by the server: HTTP callers cannot create or update keys through Better Auth", async () => {
    const { send, signUp, issue, db } = startAuth();
    const user = await signUp("browser@example.com");
    const created = await send("POST", "/api-key/create", { cookie: user.cookie }, { name: "mine" });
    expect(await errorOf(created)).toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "issue-through-account" });

    await issue(user.id, "read", null);
    const keyId = String(db.apikey?.[0]?.id);
    const updated = await send("POST", "/api-key/update", { cookie: user.cookie }, {
      keyId,
      metadata: { organizationId: "someone-elses" },
    });
    expect(await errorOf(updated)).toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "issue-through-account" });
    expect(db.apikey).toHaveLength(1);
    expect(JSON.stringify(db.apikey?.[0]?.metadata)).not.toContain("someone-elses");
    // Listing your own keys stays available.
    expect((await send("GET", "/api-key/list", { cookie: user.cookie })).status).toBe(200);
  });

  test("Better Auth's admin endpoints refuse a write key, and need a signed-in session for any key", async () => {
    const { send, signUp, issue, setRole } = startAuth();
    const user = await signUp("operator@example.com");
    setRole(user.id, "admin");
    const write = await issue(user.id, "write");
    const adminKey = await issue(user.id, "admin");

    expect(await errorOf(await send("GET", "/admin/list-users", { "x-api-key": write })))
      .toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "admin-tier" });
    // Better Auth re-reads the stored session for its admin endpoints, and a
    // key session has none. Admin keys act on the application's admin routes,
    // which AuthService.requireAdmin() guards.
    expect((await send("GET", "/admin/list-users", { "x-api-key": adminKey })).status).toBe(401);
    expect((await send("GET", "/admin/list-users", { cookie: user.cookie })).status).toBe(200);
  });

  test("a key made in an organization acts in it, and stops when the membership ends", async () => {
    const { auth, send, signUp, issue, db } = startAuth();
    const user = await signUp("member@example.com");
    const org = (await auth.api.createOrganization({
      body: { name: "Acme", slug: "acme" },
      headers: new Headers({ cookie: user.cookie }),
    })) as { id: string };
    const key = await issue(user.id, "write", org.id);

    const session = (await (await send("GET", "/get-session", { "x-api-key": key })).json()) as { session: Row };
    expect(session.session.activeOrganizationId).toBe(org.id);
    expect((await send("GET", "/organization/get-full-organization", { "x-api-key": key })).status).toBe(200);

    db.member = (db.member ?? []).filter((member) => member.userId !== user.id);
    expect(await errorOf(await send("GET", "/get-session", { "x-api-key": key })))
      .toEqual({ status: 403, code: API_KEY_FORBIDDEN, reason: "organization" });
  });

  // Every organization endpoint and the fields its schema reads. A new endpoint or
  // field fails the first expectation below: add it here, and to
  // `staysInOrganization` when it names an organization or something inside one.
  const ENDPOINTS: Record<string, string[]> = {
    "POST /organization/accept-invitation": ["invitationId"],
    "POST /organization/add-team-member": ["teamId", "userId", "organizationId"],
    "POST /organization/cancel-invitation": ["invitationId"],
    "POST /organization/check-slug": ["slug"],
    "POST /organization/create": [
      "name", "slug", "userId", "logo", "metadata", "keepCurrentActiveOrganization", "parentOrganizationId",
    ],
    "POST /organization/create-team": ["name", "organizationId"],
    "POST /organization/delete": ["organizationId"],
    "GET /organization/get-active-member": [],
    "GET /organization/get-active-member-role": ["userId", "organizationId", "organizationSlug"],
    "GET /organization/get-full-organization": ["organizationId", "organizationSlug", "membersLimit"],
    "GET /organization/get-invitation": ["id"],
    "GET /organization/get-organization": ["organizationId", "organizationSlug"],
    "POST /organization/has-permission": ["organizationId", "permission", "permissions"],
    "POST /organization/invite-member": ["email", "role", "organizationId", "resend", "teamId"],
    "POST /organization/leave": ["organizationId"],
    "GET /organization/list": [],
    "GET /organization/list-invitations": ["organizationId"],
    "GET /organization/list-members": [
      "limit", "offset", "sortBy", "sortDirection", "filterField", "filterValue", "filterOperator",
      "organizationId", "organizationSlug",
    ],
    "GET /organization/list-team-members": ["teamId"],
    "GET /organization/list-teams": ["organizationId"],
    "GET /organization/list-user-invitations": ["email"],
    "GET /organization/list-user-teams": ["userId", "organizationId"],
    "POST /organization/reject-invitation": ["invitationId"],
    "POST /organization/remove-member": ["memberIdOrEmail", "organizationId"],
    "POST /organization/remove-team": ["teamId", "organizationId"],
    "POST /organization/remove-team-member": ["teamId", "userId", "organizationId"],
    "POST /organization/set-active": ["organizationId", "organizationSlug"],
    "POST /organization/set-active-team": ["teamId"],
    "POST /organization/update": [
      "data.parentOrganizationId", "data.name", "data.slug", "data.logo", "data.metadata", "organizationId",
    ],
    "POST /organization/update-member-role": ["role", "memberId", "organizationId"],
    "POST /organization/update-team": ["teamId", "data.name", "data.organizationId"],
  };

  type SchemaDef = {
    type?: string; shape?: Record<string, unknown>; options?: unknown[];
    innerType?: unknown; in?: unknown; out?: unknown; left?: unknown; right?: unknown; element?: unknown;
  };
  function schemaFields(schema: unknown, prefix = ""): string[] {
    const def = (schema as { def?: SchemaDef } | undefined)?.def;
    if (!def) return [];
    if (def.type === "object") {
      return Object.entries(def.shape ?? {}).flatMap(([name, value]) => {
        const nested = schemaFields(value, `${prefix}${name}.`);
        return nested.length > 0 ? nested : [`${prefix}${name}`];
      });
    }
    return [def.innerType, def.in, def.out, def.left, def.right, def.element, ...(def.options ?? [])]
      .flatMap((inner) => schemaFields(inner, prefix));
  }

  type Endpoint = { path?: string; options: { method: string | string[]; body?: unknown; query?: unknown } };
  function endpointFields(api: object, include: (path: string) => boolean): Record<string, string[]> {
    const endpoints = Object.values(api) as Endpoint[];
    return Object.fromEntries(endpoints.flatMap(({ path, options }) => path && include(path)
      ? [[`${[options.method].flat().join("|")} ${path}`, [...new Set([...schemaFields(options.body), ...schemaFields(options.query)])]]]
      : []));
  }

  test("outside /organization/*, only refused endpoints take an organization, team, or invitation", () => {
    const fields = endpointFields(buildAuth(envAuthConfig()).api, (path) => !path.startsWith("/organization/"));
    const naming = Object.entries(fields).flatMap(([endpoint, names]) => {
      const found = names.filter((name) => /organization|team|invitation/i.test(name));
      return found.length > 0 ? [[endpoint, found]] : [];
    });
    // A new entry needs a decision in `staysInOrganization` before it is added here.
    expect(Object.fromEntries(naming)).toEqual({
      "POST /api-key/create": ["organizationId"],
      "GET /api-key/list": ["organizationId"],
    });
  });

  test("a key made in an organization reaches no other organization of its user", async () => {
    const { auth, send, signUp, issue, db } = startAuth();
    expect(endpointFields(auth.api, (path) => path.startsWith("/organization/"))).toEqual(ENDPOINTS);

    const user = await signUp("owner-of-two@example.com");
    const headers = new Headers({ cookie: user.cookie });
    const create = async (slug: string): Promise<{ id: string; teamId: string; invitationId: string; memberId: string }> => {
      const { id: organizationId } = (await auth.api.createOrganization({ body: { name: slug, slug }, headers })) as { id: string };
      const team = (await auth.api.createTeam({ body: { name: slug, organizationId }, headers })) as { id: string };
      const invitation = (await auth.api.createInvitation({
        body: { email: `${slug}@example.com`, role: "member", organizationId },
        headers,
      })) as { id: string };
      // Sent to the user, so that only the key keeps them from reading or answering it.
      db.invitation!.find((row) => row.id === invitation.id)!.email = "owner-of-two@example.com";
      const memberId = db.member!.find((row) => row.organizationId === organizationId)!.id as string;
      return { id: organizationId, teamId: team.id, invitationId: invitation.id, memberId };
    };
    const own = await create("own");
    const other = await create("other");
    const bound = await issue(user.id, "write", own.id);
    const unbound = await issue(user.id, "write");
    const stored = (): string => JSON.stringify([db.organization, db.team, db.teamMember, db.member, db.invitation]);
    const before = stored();

    const request = (key: string, path: string, method: string, fields: Row): Promise<Response> => method === "GET"
      ? send("GET", `${path}?${new URLSearchParams(fields as Record<string, string>)}`, { "x-api-key": key })
      : send("POST", path, { "x-api-key": key }, fields);
    const refused = { status: 403, code: API_KEY_FORBIDDEN, reason: "organization" };
    // A value that stays in the key's organization, and ones that leave it.
    const NAMING: Record<string, { own: unknown; foreign: string[] }> = {
      organizationId: { own: own.id, foreign: [other.id, "missing"] },
      "data.organizationId": { own: own.id, foreign: [other.id, "missing"] },
      "data.parentOrganizationId": { own: undefined, foreign: [other.id, "missing"] },
      organizationSlug: { own: undefined, foreign: ["other", "missing"] },
      teamId: { own: own.teamId, foreign: [other.teamId, "missing"] },
      invitationId: { own: own.invitationId, foreign: [other.invitationId, "missing"] },
      id: { own: own.invitationId, foreign: [other.invitationId, "missing"] },
      memberId: { own: own.memberId, foreign: [other.memberId, "missing"] },
      memberIdOrEmail: { own: own.memberId, foreign: [other.memberId, "missing"] },
    };
    // Fields that name no organization and nothing inside one, so that a new field
    // is put on one side or the other.
    const NAMES_NOTHING = new Set([
      "name", "slug", "logo", "metadata", "data.name", "data.slug", "data.logo", "data.metadata", "userId", "email", "role",
      "permission", "permissions", "resend", "membersLimit", "limit", "offset", "sortBy", "sortDirection", "filterField",
      "filterValue", "filterOperator",
    ]);
    const PLAIN: Row = { userId: user.id, email: "new@example.com", role: "member", "data.name": "x", name: "x" };
    let checked = 0;
    for (const [endpoint, fields] of Object.entries(ENDPOINTS)) {
      const [method, path] = endpoint.split(" ") as [string, string];
      // Refused whatever it names.
      if (path === "/organization/create") continue;
      expect(fields.filter((name) => !(name in NAMING) && !NAMES_NOTHING.has(name))).toEqual([]);
      for (const field of fields.filter((name) => name in NAMING)) {
        for (const value of NAMING[field]!.foreign) {
          // Only this field leaves the organization; every other one is valid in it.
          const sent: Row = {};
          for (const name of fields) {
            const chosen = name === field ? value : (NAMING[name]?.own ?? PLAIN[name]);
            if (chosen === undefined) continue;
            if (name.startsWith("data.")) sent.data = { ...(sent.data as Row | undefined), [name.slice(5)]: chosen };
            else sent[name] = chosen;
          }
          const reason = apiKeyDeniedAuthPath(path) ? "account-management" : "organization";
          expect({ endpoint, field, value, ...(await errorOf(await request(bound, path, method, sent))) })
            .toEqual({ endpoint, field, value, ...refused, reason });
          checked += 1;
        }
      }
    }
    expect(checked).toBe(78);
    // Lists in place of single values do not slip through.
    expect(await errorOf(await send("POST", "/organization/invite-member", { "x-api-key": bound }, {
      email: "new@example.com", role: "member", teamId: [own.teamId, other.teamId],
    }))).toEqual(refused);
    expect(await errorOf(await send("POST", "/organization/leave", { "x-api-key": bound }, { organizationId: [other.id] }))).toEqual(refused);
    expect(await errorOf(await send("GET", `/organization/list-teams?organizationId=${own.id}&organizationId=${other.id}`, { "x-api-key": bound }))).toEqual(refused);
    // Nor do the endpoints about other organizations as such.
    expect(await errorOf(await request(bound, "/organization/create", "POST", { name: "Third", slug: "third" }))).toEqual(refused);
    expect(await errorOf(await request(bound, "/organization/list-user-invitations", "GET", {}))).toEqual(refused);
    // Better Auth's key endpoints tell about keys and roles elsewhere; `GET /account/api-keys` does not.
    for (const path of ["/api-key/list", `/api-key/list?organizationId=${other.id}`, "/api-key/get?id=any"]) {
      expect(await errorOf(await send("GET", path, { "x-api-key": bound }))).toEqual(refused);
      expect((await errorOf(await send("GET", path, { "x-api-key": unbound }))).reason).not.toBe("organization");
    }
    expect(stored()).toBe(before);

    // Lists hold only the key's organization; its own stays open by id, slug, team, and by default.
    const rows = async (key: string, path: string): Promise<Row[]> => (await (await request(key, path, "GET", {})).json()) as Row[];
    await auth.api.addTeamMember({ body: { teamId: own.teamId, userId: user.id, organizationId: own.id }, headers });
    await auth.api.addTeamMember({ body: { teamId: other.teamId, userId: user.id, organizationId: other.id }, headers });
    expect((await rows(bound, "/organization/list")).map((row) => row.slug)).toEqual(["own"]);
    expect((await rows(bound, "/organization/list-user-teams")).map((row) => row.name)).toEqual(["own"]);
    for (const fields of [{}, { organizationId: own.id }, { organizationSlug: "own" }]) {
      const response = await request(bound, "/organization/get-full-organization", "GET", fields);
      expect([response.status, ((await response.json()) as Row).slug]).toEqual([200, "own"]);
    }
    expect((await request(bound, "/organization/list-team-members", "GET", { teamId: own.teamId })).status).toBe(200);
    expect((await request(bound, "/organization/get-invitation", "GET", { id: own.invitationId })).status).toBe(200);
    expect((await request(unbound, "/organization/get-invitation", "GET", { id: other.invitationId })).status).toBe(200);
    const absent = await errorOf(await request(bound, "/organization/remove-member", "POST", { memberIdOrEmail: "nobody@example.com" }));
    expect([absent.status, absent.code]).toEqual([400, "MEMBER_NOT_FOUND"]);
    expect((await request(bound, "/organization/cancel-invitation", "POST", { invitationId: own.invitationId })).status).toBe(200);
    expect((await request(bound, "/organization/update-team", "POST", { teamId: own.teamId, data: { name: "renamed" } })).status).toBe(200);

    // A key made outside an organization, and the person, reach both as before.
    expect((await rows(unbound, "/organization/list")).map((row) => row.slug)).toEqual(["own", "other"]);
    expect((await request(unbound, "/organization/update-team", "POST", {
      teamId: other.teamId, data: { name: "renamed", organizationId: other.id },
    })).status).toBe(200);
    const person = await send("GET", `/organization/get-full-organization?organizationId=${other.id}`, { cookie: user.cookie });
    expect(person.status).toBe(200);
  });

  test("an expired or disabled key, or any key while keys are off, does not authenticate", async () => {
    const { send, signUp, issue, db, turnKeysOff } = startAuth();
    const user = await signUp("lapsed@example.com");
    const expired = await issue(user.id, "read");
    const disabled = await issue(user.id, "read");
    const [first, second] = db.apikey ?? [];
    if (first) first.expiresAt = new Date(Date.now() - 1000);
    if (second) second.enabled = false;

    for (const key of [expired, disabled]) {
      expect(await errorOf(await send("GET", "/get-session", { "x-api-key": key })))
        .toMatchObject({ status: 401, code: API_KEY_INVALID });
    }
    const working = await issue(user.id, "read");
    expect((await send("GET", "/get-session", { "x-api-key": working })).status).toBe(200);
    turnKeysOff();
    expect((await send("GET", "/get-session", { "x-api-key": working })).status).toBe(401);
  });

  test("leaves other X-API-Key values to the static key module", async () => {
    const { send } = startAuth();
    const response = await send("GET", "/get-session", { "x-api-key": "static-service-key" });
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  });
});
