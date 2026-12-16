import { describe, expect, mock, test } from "bun:test";
import { API_KEY_PREFIX } from "@podosoft/podokit-contracts";
import { AccessPolicy, ApiKeyScopeRegistry, ResolvedSessions, type RequestIdentity, type ResolvedSession } from "../core/services";
import type { ApiKeyIdentity, ApiKeyResolution } from "./api-key-policy";
import type { SettingsService } from "../settings/settings.service";
import {
  AuthService,
  createRequestIdentity,
  type OrganizationMembershipCheck,
  rolesOf,
  type ApiKeyResolver,
  type AuthSession,
  type SessionResolver,
} from "./auth.service";

function settings(require2fa: boolean): SettingsService {
  return { getBool: () => require2fa } as unknown as SettingsService;
}

function session(
  overrides: Partial<AuthSession["user"]> = {},
  sessionFields: Record<string, unknown> = {},
): AuthSession {
  return { user: { id: "user-1", ...overrides }, session: sessionFields };
}

function identityFor(resolver: SessionResolver, isMember: OrganizationMembershipCheck = async () => true): RequestIdentity {
  return createRequestIdentity(new AuthService(settings(false), new AccessPolicy(), { resolveSession: resolver }), isMember);
}

describe("AuthService", () => {
  test("normalizes string and array roles", () => {
    expect(rolesOf(session({ role: "user, admin" }).user)).toEqual(["user", "admin"]);
    expect(rolesOf(session({ role: ["owner"] }).user)).toEqual(["owner"]);
  });

  test("keeps explicitly public routes unauthenticated", async () => {
    const policy = new AccessPolicy();
    policy.register("GET", "/public", "public");
    const service = new AuthService(settings(false), policy, { resolveSession: async () => null });
    await expect(service.guard(new Request("http://localhost/public"))).resolves.toBeUndefined();
  });

  test("requires a session by default", async () => {
    const service = new AuthService(settings(false), new AccessPolicy(), { resolveSession: async () => null });
    const result = service.guard(new Request("http://localhost/private"));
    await expect(result).rejects.toMatchObject({ code: "AUTH_REQUIRED", statusCode: 401 });
  });

  test("requires two-factor enrolment when the policy is enabled", async () => {
    const service = new AuthService(
      settings(true),
      new AccessPolicy(),
      { resolveSession: async () => session({ twoFactorEnabled: false }) },
    );
    const result = service.guard(new Request("http://localhost/private"));
    await expect(result).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED", statusCode: 403 });
  });

  test("requires the admin role for admin operations", async () => {
    const service = new AuthService(
      settings(false),
      new AccessPolicy(),
      { resolveSession: async () => session({ role: "user" }) },
    );
    await expect(service.requireAdmin(new Request("http://localhost/account/settings")))
      .rejects.toMatchObject({ code: "ADMIN_REQUIRED", statusCode: 403 });
  });
});

describe("AuthService resolved sessions", () => {
  const expiresAt = new Date("2030-01-02T03:04:05.000Z");

  function reporting(resolver: SessionResolver): { service: AuthService; reported: ResolvedSession[] } {
    const resolvedSessions = new ResolvedSessions();
    const reported: ResolvedSession[] = [];
    resolvedSessions.listen((resolved) => reported.push(resolved));
    return {
      service: new AuthService(settings(false), new AccessPolicy(), { resolveSession: resolver, resolvedSessions }),
      reported,
    };
  }

  test("reports each resolved session once per request, before callers continue", async () => {
    const resolver = mock(async () => session({}, { token: "session-token", expiresAt }));
    const { service, reported } = reporting(resolver);
    const request = new Request("http://localhost/private");

    await service.requireSession(request);
    expect(reported).toEqual([{ token: "session-token", userId: "user-1", expiresAt }]);
    await service.session(request);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(reported).toHaveLength(1);

    // A serialized expiry is accepted too.
    const serialized = reporting(async () => session({}, { token: "t2", expiresAt: expiresAt.toISOString() }));
    await serialized.service.session(new Request("http://localhost/private"));
    expect(serialized.reported).toEqual([{ token: "t2", userId: "user-1", expiresAt }]);
  });

  test("reports nothing without a session, a token, or a valid expiry, and keeps lookup errors", async () => {
    for (const resolver of [
      async () => null,
      async () => session({}, { expiresAt }),
      async () => session({}, { token: "session-token", expiresAt: "soon" }),
    ]) {
      const { service, reported } = reporting(resolver);
      await service.session(new Request("http://localhost/private"));
      expect(reported).toEqual([]);
    }
    const failing = reporting(async () => {
      throw new Error("database down");
    });
    await expect(failing.service.session(new Request("http://localhost/private"))).rejects.toThrow("database down");
    expect(failing.reported).toEqual([]);
  });
});

describe("createRequestIdentity", () => {
  const request = (): Request => new Request("http://localhost/events");

  test("treats a request without a session as anonymous", async () => {
    const identity = identityFor(async () => null);
    const anonymous = request();
    expect(await identity.userId(anonymous)).toBeUndefined();
    expect(await identity.isAdmin(anonymous)).toBe(false);
    expect(await identity.roles(anonymous)).toEqual([]);
    expect(await identity.activeOrganizationId(anonymous)).toBeUndefined();
  });

  test("reads every role from the comma-separated admin plugin format", async () => {
    const identity = identityFor(async () => session({ role: "user,admin" }));
    const signedIn = request();
    expect(await identity.userId(signedIn)).toBe("user-1");
    expect(await identity.roles(signedIn)).toEqual(["user", "admin"]);
    expect(await identity.isAdmin(signedIn)).toBe(true);
  });

  test("reads roles stored as an array", async () => {
    const identity = identityFor(async () => session({ role: ["moderator"] }));
    const signedIn = request();
    expect(await identity.roles(signedIn)).toEqual(["moderator"]);
    expect(await identity.isAdmin(signedIn)).toBe(false);
  });

  test("returns no roles when the user has none", async () => {
    const identity = identityFor(async () => session({ role: null }));
    expect(await identity.roles(request())).toEqual([]);
  });

  test("reads the active organization from the session", async () => {
    const active = identityFor(async () => session({}, { activeOrganizationId: "org-1" }));
    expect(await active.activeOrganizationId(request())).toBe("org-1");

    const cleared = identityFor(async () => session({}, { activeOrganizationId: null }));
    expect(await cleared.activeOrganizationId(request())).toBeUndefined();

    const missing = identityFor(async () => session());
    expect(await missing.activeOrganizationId(request())).toBeUndefined();
  });

  test("ignores an active organization the user is no longer a member of", async () => {
    const isMember = mock(async (_userId: string, organizationId: string) => organizationId === "org-2");
    const left = identityFor(async () => session({}, { activeOrganizationId: "org-1" }), isMember);
    expect(await left.activeOrganizationId(request())).toBeUndefined();
    expect(isMember).toHaveBeenCalledWith("user-1", "org-1");

    const member = identityFor(async () => session({}, { activeOrganizationId: "org-2" }), isMember);
    expect(await member.activeOrganizationId(request())).toBe("org-2");
  });

  test("resolves the session once per request across all questions", async () => {
    const resolver = mock(async (_headers: Headers): Promise<AuthSession | null> =>
      session({ role: "admin" }, { activeOrganizationId: "org-1" }));
    const identity = identityFor(resolver);
    const first = request();

    await Promise.all([
      identity.userId(first),
      identity.isAdmin(first),
      identity.roles(first),
      identity.activeOrganizationId(first),
    ]);
    await identity.roles(first);
    expect(resolver).toHaveBeenCalledTimes(1);

    await identity.userId(request());
    expect(resolver).toHaveBeenCalledTimes(2);
  });
});

describe("AuthService with a personal API key", () => {
  const key = `${API_KEY_PREFIX}${"k".repeat(64)}`;

  function keyRequest(method = "GET", path = "/todos"): Request {
    return new Request(`http://localhost${path}`, { method, headers: { "x-api-key": key } });
  }

  function keyIdentity(overrides: Partial<ApiKeyIdentity> = {}): ApiKeyIdentity {
    return { keyId: "key-1", name: "ci", userId: "user-1", tier: "write", scopes: [], organizationId: null, ...overrides };
  }

  function withKey(
    resolution: ApiKeyResolution,
    options: { scopes?: ApiKeyScopeRegistry; require2fa?: boolean } = {},
  ): { service: AuthService; cookieLookups: number } {
    const state = { cookieLookups: 0 };
    const resolveApiKey: ApiKeyResolver = async () => resolution;
    const service = new AuthService(settings(options.require2fa ?? false), new AccessPolicy(), {
      resolveSession: async () => {
        state.cookieLookups += 1;
        return session({ role: "admin" });
      },
      resolveApiKey,
      apiKeyScopes: options.scopes,
    });
    return {
      service,
      get cookieLookups() {
        return state.cookieLookups;
      },
    };
  }

  function valid(identity: Partial<ApiKeyIdentity> = {}, user: Record<string, unknown> = {}): ApiKeyResolution {
    return { ok: true, identity: keyIdentity(identity), user: { id: "user-1", ...user } };
  }

  test("a key takes the place of the cookie session and carries the key and its organization", async () => {
    const subject = withKey(valid({ organizationId: "org-1" }, { name: "Key user" }));
    const resolved = await subject.service.requireSession(keyRequest());
    expect(resolved.user).toMatchObject({ id: "user-1", name: "Key user" });
    expect(resolved.apiKey).toMatchObject({ keyId: "key-1", tier: "write" });
    expect(resolved.session).toMatchObject({ id: "key-1", userId: "user-1", activeOrganizationId: "org-1" });
    expect(await subject.service.apiKey(keyRequest())).toMatchObject({ keyId: "key-1" });
    expect(subject.cookieLookups).toBe(0);
  });

  test("an invalid key is a 401, not a fall back to the cookie", async () => {
    const subject = withKey({ ok: false, status: 401 });
    await expect(subject.service.requireSession(keyRequest())).rejects.toMatchObject({ code: "API_KEY_INVALID", statusCode: 401 });
    expect(subject.cookieLookups).toBe(0);
  });

  test("a read key may only read", async () => {
    const { service } = withKey(valid({ tier: "read" }));
    await expect(service.requireSession(keyRequest("GET"))).resolves.toBeDefined();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(service.requireSession(keyRequest(method)))
        .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", statusCode: 403, details: { reason: "read-only" } });
    }
  });

  test("requireOrganization keeps a key in the organization it was made in", async () => {
    const refused = { code: "API_KEY_FORBIDDEN", statusCode: 403, details: { reason: "organization" } };
    const bound = withKey(valid({ organizationId: "org-1" })).service;
    await expect(bound.requireOrganization(keyRequest(), "org-1")).resolves.toMatchObject({ user: { id: "user-1" } });
    await expect(bound.requireOrganization(keyRequest(), "org-2")).rejects.toMatchObject(refused);
    await expect(bound.requireOrganization(keyRequest(), null)).rejects.toMatchObject(refused);
    const unbound = withKey(valid({ organizationId: null })).service;
    await expect(unbound.requireOrganization(keyRequest(), "org-2")).resolves.toBeDefined();
    await expect(withKey({ ok: false, status: 401 }).service.requireOrganization(keyRequest(), "org-1"))
      .rejects.toMatchObject({ code: "API_KEY_INVALID" });
  });

  test("requireAdmin refuses a write key even for an administrator", async () => {
    const { service } = withKey(valid({ tier: "write" }, { role: "admin" }));
    await expect(service.requireAdmin(keyRequest()))
      .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", statusCode: 403, details: { reason: "admin-tier" } });
    const identity = createRequestIdentity(service, async () => true);
    expect(await identity.isAdmin(keyRequest())).toBe(false);
    expect(await identity.roles(keyRequest())).toEqual([]);
  });

  test("an admin key works only while its user is an administrator", async () => {
    const admin = withKey(valid({ tier: "admin" }, { role: "admin" }));
    await expect(admin.service.requireAdmin(keyRequest())).resolves.toMatchObject({ apiKey: { tier: "admin" } });
    expect(await createRequestIdentity(admin.service, async () => true).isAdmin(keyRequest())).toBe(true);

    const demoted = withKey(valid({ tier: "admin" }, { role: "user" }));
    await expect(demoted.service.requireAdmin(keyRequest())).rejects.toMatchObject({ code: "ADMIN_REQUIRED", statusCode: 403 });
    expect(await createRequestIdentity(demoted.service, async () => true).isAdmin(keyRequest())).toBe(false);
  });

  test("a key never passes requireInteractiveSession; a signed-in person does", async () => {
    const { service } = withKey(valid({ tier: "admin" }, { role: "admin" }));
    await expect(service.requireInteractiveSession(keyRequest("POST")))
      .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", details: { reason: "account-management" } });
    await expect(service.requireInteractiveSession(new Request("http://localhost/account/api-keys", { method: "POST" })))
      .resolves.toMatchObject({ user: { id: "user-1" } });
  });

  test("refuses a key whose user left its organization or whose account is unavailable", async () => {
    for (const reason of ["organization", "account-unavailable"] as const) {
      const { service } = withKey({ ok: false, status: 403, reason });
      await expect(service.requireSession(keyRequest()))
        .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", statusCode: 403, details: { reason } });
    }
  });

  test("requireScope needs the scope on the key, and an adminOnly scope needs an administrator now", async () => {
    const scopes = new ApiKeyScopeRegistry();
    scopes.register({ id: "workflow:approve", labelKey: "scopes.approve", adminOnly: false });
    scopes.register({ id: "workflow:admin", labelKey: "scopes.admin", adminOnly: true });

    const granted = withKey(valid({ scopes: ["workflow:approve", "workflow:admin"] }, { role: "user" }), { scopes });
    await expect(granted.service.requireScope(keyRequest(), "workflow:approve")).resolves.toBeDefined();
    await expect(granted.service.requireScope(keyRequest(), "workflow:admin"))
      .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", details: { reason: "scope" } });

    const missing = withKey(valid({ scopes: [] }), { scopes });
    await expect(missing.service.requireScope(keyRequest(), "workflow:approve"))
      .rejects.toMatchObject({ code: "API_KEY_FORBIDDEN", details: { reason: "scope" } });
    // A signed-in person is not limited by scopes.
    await expect(missing.service.requireScope(new Request("http://localhost/x"), "workflow:approve")).resolves.toBeDefined();
  });

  test("two-factor enforcement applies to key sessions as to any other", async () => {
    const { service } = withKey(valid({}, { twoFactorEnabled: false }), { require2fa: true });
    await expect(service.guard(keyRequest())).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED" });
  });
});
