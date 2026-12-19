import { AppException } from "@podosoft/podokit-contracts";
import type { AccessPolicy, ApiKeyScopeRegistry, RequestIdentity, ResolvedSessions } from "../core/services";
import type { SettingsService } from "../settings/settings.service";
import {
  apiKeyAllowsOrganization,
  apiKeyForbidden,
  apiKeyInvalid,
  apiKeyRefusal,
  apiKeySessionRecord,
  contextApiKeyStore,
  presentedApiKey,
  resolveApiKey,
  type ApiKeyAuthContext,
  type ApiKeyIdentity,
  type ApiKeyResolution,
} from "./api-key-policy";
import { getAuth, refreshForRequest } from "./auth-provider";
import { featureFlags } from "./auth-config-store";
import { readFeatureFlags } from "./feature-gate";
import { rethrowAuthError } from "./database-outage";
import { authDatabaseReachable, closeAuthDatabase } from "./db";

export interface AuthUser extends Record<string, unknown> {
  id: string;
  role?: string | string[] | null;
  twoFactorEnabled?: boolean;
}

export interface AuthSession {
  user: AuthUser;
  session: Record<string, unknown>;
  /** Set when the request authenticated with a personal API key. */
  apiKey?: ApiKeyIdentity;
}

export type SessionResolver = (headers: Headers) => Promise<AuthSession | null>;

/** Validates a personal API key; see `resolveApiKey` in api-key-policy.ts. */
export type ApiKeyResolver = (plaintext: string) => Promise<ApiKeyResolution>;

/** Resolves a key against the current Better Auth instance's database. */
export async function defaultApiKeyResolver(plaintext: string): Promise<ApiKeyResolution> {
  await refreshForRequest();
  const context = (await getAuth().$context) as unknown as ApiKeyAuthContext;
  const keysEnabled = async (): Promise<boolean> => (await readFeatureFlags(featureFlags)).apiKey;
  return resolveApiKey(contextApiKeyStore(context, keysEnabled), plaintext).catch((error: unknown) =>
    rethrowAuthError(error, authDatabaseReachable),
  );
}

function defaultSessionResolver(headers: Headers): Promise<AuthSession | null> {
  return refreshForRequest()
    .then(() => getAuth().api.getSession({ headers }))
    .then(
      (session) => session as AuthSession | null,
      (error: unknown) => rethrowAuthError(error, authDatabaseReachable),
    );
}

export function rolesOf(user: AuthUser): string[] {
  if (Array.isArray(user.role)) return user.role;
  return (user.role ?? "").split(",").map((role) => role.trim()).filter(Boolean);
}

function activeOrganizationOf(session: AuthSession): string | undefined {
  const value = session.session.activeOrganizationId;
  return typeof value === "string" && value !== "" ? value : undefined;
}

export interface AuthServiceOptions {
  /** Looks a request's session up; Better Auth's getSession by default. */
  resolveSession?: SessionResolver;
  /** Validates a personal API key from `X-API-Key`. */
  resolveApiKey?: ApiKeyResolver;
  /** The application's API key scopes, for `requireScope()`. */
  apiKeyScopes?: ApiKeyScopeRegistry;
  /** Receives every session this service resolves, such as for the rate limiter. */
  resolvedSessions?: ResolvedSessions;
}

/** Whether a key may act as an administrator: an admin key of a user who is one now. */
function keyAllowsAdmin(session: AuthSession): boolean {
  return !session.apiKey || session.apiKey.tier === "admin";
}

export class AuthService {
  private readonly sessions = new WeakMap<Request, Promise<AuthSession | null>>();
  // Requests whose X-API-Key held a personal key that did not validate.
  private readonly invalidKeys = new WeakSet<Request>();
  private readonly resolveSession: SessionResolver;
  private readonly resolveApiKey: ApiKeyResolver;
  private readonly apiKeyScopes: ApiKeyScopeRegistry | undefined;
  private readonly resolvedSessions: ResolvedSessions | undefined;

  constructor(
    private readonly settings: SettingsService,
    private readonly accessPolicy: AccessPolicy,
    options: AuthServiceOptions = {},
  ) {
    this.resolveSession = options.resolveSession ?? defaultSessionResolver;
    this.resolveApiKey = options.resolveApiKey ?? defaultApiKeyResolver;
    this.apiKeyScopes = options.apiKeyScopes;
    this.resolvedSessions = options.resolvedSessions;
  }

  /**
   * The request's session, looked up once per request. A personal API key in
   * `X-API-Key` takes the place of a cookie or bearer session: the result is
   * the key's user with `apiKey` set, or null when the key does not validate.
   * A key the account or its tier does not allow here rejects with
   * `API_KEY_FORBIDDEN`, such as a `read` key on a POST.
   */
  session(request: Request): Promise<AuthSession | null> {
    const cached = this.sessions.get(request);
    if (cached) return cached;
    const key = presentedApiKey(request.headers);
    const result = key
      ? this.keySession(request, key)
      : this.resolveSession(request.headers).then((session) => {
        if (session) this.report(session);
        return session;
      });
    this.sessions.set(request, result);
    return result;
  }

  async requireSession(request: Request): Promise<AuthSession> {
    const session = await this.session(request);
    if (!session) {
      if (this.invalidKeys.has(request)) throw apiKeyInvalid();
      throw new AppException("AUTH_REQUIRED", "Authentication is required", 401);
    }
    return session;
  }

  /**
   * An administrator. A request authenticated by an API key also needs an
   * `admin` key, and the user must be an administrator now, so demoting the
   * user stops their admin keys at once.
   */
  async requireAdmin(request: Request): Promise<AuthSession> {
    const session = await this.requireSession(request);
    if (!keyAllowsAdmin(session)) throw apiKeyForbidden("admin-tier");
    if (!rolesOf(session.user).includes("admin")) {
      throw new AppException("ADMIN_REQUIRED", "Administrator access is required", 403);
    }
    return session;
  }

  /**
   * A session a person signed in to, not an API key. Use it for anything that
   * manages credentials or sessions: a key never creates or revokes a key,
   * changes a password, or ends a session.
   */
  async requireInteractiveSession(request: Request): Promise<AuthSession> {
    const session = await this.requireSession(request);
    if (session.apiKey) throw apiKeyForbidden("account-management");
    return session;
  }

  /**
   * A session allowed `scope`. A signed-in person has every scope; an API key
   * needs it among its scopes, and an `adminOnly` scope applies only while the
   * user is an administrator.
   */
  async requireScope(request: Request, scope: string): Promise<AuthSession> {
    const session = await this.requireSession(request);
    const key = session.apiKey;
    if (!key) return session;
    const adminOnly = this.apiKeyScopes?.get(scope)?.adminOnly ?? false;
    if (!key.scopes.includes(scope) || (adminOnly && !rolesOf(session.user).includes("admin"))) {
      throw apiKeyForbidden("scope");
    }
    return session;
  }

  /**
   * A session whose request may act in an organization. An API key made in one
   * works only there, and is refused for any other, or for null. Whether the
   * user is a member, and with which role, is still for the caller to check.
   */
  async requireOrganization(request: Request, organizationId: string | null): Promise<AuthSession> {
    const session = await this.requireSession(request);
    if (!apiKeyAllowsOrganization(session.apiKey, organizationId)) throw apiKeyForbidden("organization");
    return session;
  }

  /** The personal API key the request authenticated with, or null. */
  async apiKey(request: Request): Promise<ApiKeyIdentity | null> {
    return (await this.session(request))?.apiKey ?? null;
  }

  async guard(request: Request): Promise<void> {
    if (this.accessPolicy.resolve(request) !== "session") return;
    const session = await this.requireSession(request);
    if (session.user.twoFactorEnabled || !(await this.settings.getBool("require2fa"))) return;
    const path = new URL(request.url).pathname;
    if (path === "/account/require-2fa" || path === "/account/settings") return;
    throw new AppException(
      "TWO_FACTOR_REQUIRED",
      "Two-factor enrolment is required.",
      403,
    );
  }

  async close(): Promise<void> {
    await closeAuthDatabase();
  }

  private async keySession(request: Request, key: string): Promise<AuthSession | null> {
    const resolution = await this.resolveApiKey(key);
    if (!resolution.ok) {
      if (resolution.status === 403) throw apiKeyForbidden(resolution.reason);
      this.invalidKeys.add(request);
      return null;
    }
    const { identity, user } = resolution;
    const refusal = apiKeyRefusal(identity, { method: request.method });
    if (refusal) throw apiKeyForbidden(refusal);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    return { user: user as AuthUser, session: apiKeySessionRecord(identity, expiresAt), apiKey: identity };
  }

  private report(session: AuthSession): void {
    const { token, expiresAt } = session.session;
    const expires = expiresAt instanceof Date ? expiresAt : new Date(String(expiresAt));
    if (!this.resolvedSessions || typeof token !== "string" || Number.isNaN(expires.getTime())) return;
    this.resolvedSessions.report({ token, userId: session.user.id, expiresAt: expires });
  }
}

/** Whether a user is currently a member of an organization. */
export type OrganizationMembershipCheck = (userId: string, organizationId: string) => Promise<boolean>;

/**
 * Answers identity questions for other modules from the one session lookup
 * memoized per request. A session's active organization counts only while the
 * user is still a member, whatever the session row says.
 */
export function createRequestIdentity(auth: AuthService, isMember: OrganizationMembershipCheck): RequestIdentity {
  return {
    userId: async (request) => (await auth.session(request))?.user.id,
    // An API key below the admin tier never counts as an administrator.
    isAdmin: async (request) => {
      const session = await auth.session(request);
      return session !== null && keyAllowsAdmin(session) && rolesOf(session.user).includes("admin");
    },
    roles: async (request) => {
      const session = await auth.session(request);
      if (!session) return [];
      const roles = rolesOf(session.user);
      return keyAllowsAdmin(session) ? roles : roles.filter((role) => role !== "admin");
    },
    activeOrganizationId: async (request) => {
      const session = await auth.session(request);
      const organizationId = session ? activeOrganizationOf(session) : undefined;
      if (!session || organizationId === undefined) return undefined;
      return (await isMember(session.user.id, organizationId)) ? organizationId : undefined;
    },
    // From the same session every other answer reads: a request that acts as a key's
    // user carries `apiKey`, whichever way the key arrived.
    credential: async (request) => {
      const session = await auth.session(request);
      if (!session) return undefined;
      if (session.apiKey) return "api-key";
      // The admin plugin marks a session an administrator opened as this user.
      const { impersonatedBy } = session.session;
      return typeof impersonatedBy === "string" && impersonatedBy !== "" ? "impersonated" : "session";
    },
  };
}
