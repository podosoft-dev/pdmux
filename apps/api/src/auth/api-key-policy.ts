import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { API_KEY_TABLE_NAME, apiKey, defaultKeyHasher } from "@better-auth/api-key";
import {
  API_KEY_FORBIDDEN,
  API_KEY_INVALID,
  API_KEY_PREFIX,
  API_KEY_TIERS,
  AppException,
  type ApiKeyForbiddenReason,
  type ApiKeyTier,
} from "@podosoft/podokit-contracts";

// The boundary of a personal API key: what a key-authenticated request may do,
// whichever way it reaches the API. AuthService applies it to the application's
// routes; the two Better Auth plugins below apply it to /api/auth/*. This file
// imports nothing from auth-provider.ts, so auth.ts can use it.

export { API_KEY_PREFIX, API_KEY_TIERS, type ApiKeyTier } from "@podosoft/podokit-contracts";

/** The request header a personal API key is read from. */
export const API_KEY_HEADER = "x-api-key";

/** Who and what a valid personal API key stands for. */
export interface ApiKeyIdentity {
  keyId: string;
  name: string | null;
  /** The user the key acts as. */
  userId: string;
  tier: ApiKeyTier;
  /** Application-defined scopes; see `API_KEY_SCOPES` in core/services.ts. */
  scopes: string[];
  /** The only organization the key acts in, or null for a key made outside one. */
  organizationId: string | null;
}

/**
 * Whether a request may act in an organization as far as its key goes. A key
 * made in an organization works only there; a key made outside one, and a
 * person's own session, are judged by the user's role alone.
 */
export function apiKeyAllowsOrganization(
  identity: Pick<ApiKeyIdentity, "organizationId"> | null | undefined,
  organizationId: string | null,
): boolean {
  return !identity?.organizationId || identity.organizationId === organizationId;
}

/** What `permissions` holds on a stored key. Only the server writes it. */
export interface ApiKeyPermissions extends Record<string, string[]> {
  access: [ApiKeyTier];
  scopes: string[];
}

/** What `metadata` holds on a stored key. Only the server writes it. */
export interface ApiKeyMetadata {
  organizationId: string | null;
}

export function apiKeyPermissions(tier: ApiKeyTier, scopes: readonly string[]): ApiKeyPermissions {
  return { access: [tier], scopes: [...new Set(scopes)] };
}

/** The `x-api-key` value when it is a personal key; anything else is not ours to read. */
export function presentedApiKey(headers: Headers | null | undefined): string | null {
  const value = headers?.get(API_KEY_HEADER)?.trim();
  return value && value.startsWith(API_KEY_PREFIX) ? value : null;
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method.toUpperCase());
}

/** A key row as Better Auth's adapter returns it. JSON columns may arrive as text. */
export interface ApiKeyRecord {
  id: string;
  name?: string | null;
  start?: string | null;
  referenceId: string;
  enabled?: boolean | null;
  expiresAt?: Date | string | null;
  createdAt?: Date | string | null;
  lastRequest?: Date | string | null;
  permissions?: unknown;
  metadata?: unknown;
}

function parsed(value: unknown): unknown {
  let current = value;
  // Older Better Auth versions stored metadata stringified twice.
  for (let depth = 0; depth < 2 && typeof current === "string"; depth += 1) {
    try {
      current = JSON.parse(current) as unknown;
    } catch {
      return undefined;
    }
  }
  return current;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The key's single tier, or null when it has none or several (a key issued before tiers). */
export function tierOf(permissions: unknown): ApiKeyTier | null {
  const value = parsed(permissions);
  if (!isRecord(value) || !Array.isArray(value.access) || value.access.length !== 1) return null;
  const [tier] = value.access;
  return (API_KEY_TIERS as readonly unknown[]).includes(tier) ? (tier as ApiKeyTier) : null;
}

export function scopesOf(permissions: unknown): string[] {
  const value = parsed(permissions);
  if (!isRecord(value) || !Array.isArray(value.scopes)) return [];
  return value.scopes.filter((scope): scope is string => typeof scope === "string");
}

export function organizationOf(metadata: unknown): string | null {
  const value = parsed(metadata);
  if (!isRecord(value)) return null;
  return typeof value.organizationId === "string" && value.organizationId !== "" ? value.organizationId : null;
}

/** The identity a stored key carries, or null when it has no valid tier. */
export function identityFromRecord(record: ApiKeyRecord): ApiKeyIdentity | null {
  const tier = tierOf(record.permissions);
  if (!tier) return null;
  return {
    keyId: record.id,
    name: record.name ?? null,
    userId: record.referenceId,
    tier,
    scopes: scopesOf(record.permissions),
    organizationId: organizationOf(record.metadata),
  };
}

function time(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** Enabled and not past its expiry. */
export function recordUsable(record: ApiKeyRecord, now: Date): boolean {
  if (record.enabled === false) return false;
  const expires = time(record.expiresAt);
  return expires === null || expires > now.getTime();
}

/** The user fields the boundary reads. */
export interface ApiKeyUser extends Record<string, unknown> {
  id: string;
  role?: string | string[] | null;
  banned?: boolean | null;
  banExpires?: Date | string | null;
  signupApproved?: boolean | null;
}

/** Banned (and the ban has not lapsed) or still waiting for approval. */
export function userUnavailable(user: ApiKeyUser, now: Date): boolean {
  if (user.signupApproved === false) return true;
  if (user.banned !== true) return false;
  const until = time(user.banExpires);
  return until === null || until > now.getTime();
}

/**
 * Better Auth endpoints a key may never call, whatever its tier: those that
 * manage credentials or sessions, start a sign-in, or hand out another
 * credential. `/token` signs a JWT, `/oauth2/*` issues OAuth codes and tokens,
 * `/get-access-token` returns a linked provider's token, and `/list-sessions`
 * returns session tokens, so a read key could become a full session. A key's
 * organization is fixed when it is made, so it cannot switch organization or
 * team. Paths are relative to `/api/auth`. Listing and reading keys stays open
 * here; `OTHER_ORGANIZATION_PATHS` closes both to a key made in an organization.
 */
const DENIED_PREFIXES = [
  "/api-key/",
  "/two-factor/",
  "/passkey/",
  "/multi-session/",
  "/sign-in/",
  "/sign-up/",
  "/magic-link/",
  "/email-otp/",
  "/phone-number/",
  "/oauth2/",
  "/admin/oauth2/",
];
const ALLOWED_UNDER_DENIED = new Set(["/api-key/list", "/api-key/get"]);
const DENIED_PATHS = new Set([
  "/change-password",
  "/set-password",
  "/reset-password",
  "/request-password-reset",
  "/forget-password",
  "/change-email",
  "/delete-user",
  "/delete-user/callback",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/sign-out",
  "/link-social",
  "/unlink-account",
  "/token",
  "/list-sessions",
  "/update-session",
  "/get-access-token",
  "/refresh-token",
  "/organization/set-active",
  "/organization/set-active-team",
  "/admin/list-user-sessions",
  "/admin/impersonate-user",
  "/admin/stop-impersonating",
  "/admin/set-user-password",
  "/admin/revoke-user-session",
  "/admin/revoke-user-sessions",
]);

export function apiKeyDeniedAuthPath(path: string): boolean {
  if (ALLOWED_UNDER_DENIED.has(path)) return false;
  return DENIED_PATHS.has(path) || DENIED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Why a key may not make this request, or null. `path` is a Better Auth path for
 * requests to /api/auth/*; application routes pass none and decide admin access
 * through `AuthService.requireAdmin()`. Without a method (an in-process Better
 * Auth call) the method check is left to the application route that made it.
 */
export function apiKeyRefusal(
  identity: ApiKeyIdentity,
  request: { method?: string; authPath?: string },
): ApiKeyForbiddenReason | null {
  if (request.authPath !== undefined && apiKeyDeniedAuthPath(request.authPath)) return "account-management";
  if (identity.tier === "read" && request.method !== undefined && !isReadMethod(request.method)) return "read-only";
  if (request.authPath?.startsWith("/admin/") && identity.tier !== "admin") return "admin-tier";
  return null;
}

const REFUSAL_MESSAGES: Record<ApiKeyForbiddenReason, string> = {
  "read-only": "This API key can only read.",
  "admin-tier": "Administrator routes need an admin API key.",
  "account-management": "API keys cannot manage keys, passwords, email, two-factor, passkeys, or sessions, or read session tokens.",
  organization: "This API key works only in the organization it was made in, while its user is a member.",
  scope: "This API key does not have the scope this request needs.",
  "account-unavailable": "The account of this API key is banned or waiting for approval.",
  "issue-through-account": "Create API keys with POST /account/api-keys, which sets their access.",
};

/** The REST error for a refused key request. */
export function apiKeyForbidden(reason: ApiKeyForbiddenReason): AppException {
  return new AppException(API_KEY_FORBIDDEN, REFUSAL_MESSAGES[reason], 403, { reason });
}

export function apiKeyInvalid(): AppException {
  return new AppException(API_KEY_INVALID, "The API key is invalid, expired, or turned off.", 401);
}

/** The Better Auth error for a refused key request, with the same code and reason. */
function forbiddenError(reason: ApiKeyForbiddenReason): APIError {
  return new APIError("FORBIDDEN", { code: API_KEY_FORBIDDEN, message: REFUSAL_MESSAGES[reason], details: { reason } });
}

function invalidError(): APIError {
  return new APIError("UNAUTHORIZED", { code: API_KEY_INVALID, message: "The API key is invalid, expired, or turned off." });
}

/** What a Better Auth organization request names, other than an organization id. */
export interface OrganizationReference {
  model: "organization" | "team" | "invitation" | "member";
  field: "slug" | "id";
  value: string;
}

const ORGANIZATION_PATH = "/organization/";
/**
 * Endpoints that reach past the key's organization by their nature: creating
 * one, the user's invitations to join, and the user's keys in every
 * organization, which `GET /account/api-keys` lists for this one.
 */
const OTHER_ORGANIZATION_PATHS = new Set([
  "/organization/create",
  "/organization/list-user-invitations",
  "/api-key/list",
  "/api-key/get",
]);
/** Request fields that hold an organization id. */
const ORGANIZATION_ID_FIELDS = ["organizationId", "parentOrganizationId"];
/** Request fields that hold the id of something in an organization. */
const REFERENCE_FIELDS: ReadonlyArray<[field: string, model: "team" | "invitation" | "member"]> = [
  ["teamId", "team"],
  ["invitationId", "invitation"],
  ["memberId", "member"],
  ["memberIdOrEmail", "member"],
];
/** Endpoints that answer for every organization of the user, and the field that names it in each row. */
const ORGANIZATION_LISTS = new Map([
  ["/organization/list", "id"],
  ["/organization/list-user-teams", "organizationId"],
]);

/** The values of a request field as text, the way Better Auth may coerce them. */
function fieldValues(source: unknown, field: string): string[] {
  if (!isRecord(source)) return [];
  const value = source[field];
  return (Array.isArray(value) ? value : [value])
    .filter((entry) => entry !== undefined && entry !== null && entry !== "")
    .map(String);
}

/**
 * Whether a request to `/api/auth/organization/*` stays inside the key's
 * organization. A request that names none acts in the active organization, which
 * is the key's. One that names an unknown team, invitation, or member is refused
 * as well, so the answer does not tell whether it exists.
 */
export async function staysInOrganization(
  store: Pick<ApiKeyStore, "organizationIdOf">,
  identity: ApiKeyIdentity,
  request: { path: string; body?: unknown; query?: unknown },
): Promise<boolean> {
  if (!identity.organizationId) return true;
  if (OTHER_ORGANIZATION_PATHS.has(request.path)) return false;
  if (!request.path.startsWith(ORGANIZATION_PATH)) return true;
  const sources = [request.body, request.query];
  // `/organization/update-team` takes the organization inside `data`.
  if (isRecord(request.body)) sources.push(request.body.data);
  const values = (field: string): Set<string> => new Set(sources.flatMap((source) => fieldValues(source, field)));
  for (const field of ORGANIZATION_ID_FIELDS) {
    for (const id of values(field)) if (id !== identity.organizationId) return false;
  }
  const references = [...values("organizationSlug")].map(
    (value): OrganizationReference => ({ model: "organization", field: "slug", value }),
  );
  // `/organization/get-invitation` names its invitation `id`.
  const fields = request.path === "/organization/get-invitation" ? [...REFERENCE_FIELDS, ["id", "invitation"] as const] : REFERENCE_FIELDS;
  for (const [field, model] of fields) {
    for (const value of values(field)) {
      // Better Auth looks an email up inside the organization already.
      if (field !== "memberIdOrEmail" || !value.includes("@")) references.push({ model, field: "id", value });
    }
  }
  // Each distinct reference costs one lookup, and the first foreign one ends it.
  for (const reference of references) {
    if ((await store.organizationIdOf(reference)) !== identity.organizationId) return false;
  }
  return true;
}

/** Reads keys, users, and memberships. `contextApiKeyStore` backs it with Better Auth's adapter. */
export interface ApiKeyStore {
  keysEnabled(): Promise<boolean>;
  findKey(hashedKey: string): Promise<ApiKeyRecord | null>;
  findUser(id: string): Promise<ApiKeyUser | null>;
  isMember(organizationId: string, userId: string): Promise<boolean>;
  /** The organization a slug, team, invitation, or membership belongs to, or null when there is none. */
  organizationIdOf(reference: OrganizationReference): Promise<string | null>;
  /** Records when the key was last used. */
  touch(keyId: string, at: Date): Promise<void>;
}

export type ApiKeyResolution =
  | { ok: true; identity: ApiKeyIdentity; user: ApiKeyUser }
  | { ok: false; status: 401 }
  | { ok: false; status: 403; reason: ApiKeyForbiddenReason };

/** Last-used times are written at most this often per key. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Validates a personal key and the account behind it: the prefix, a stored,
 * enabled, unexpired key with a tier, keys turned on, and a user who is neither
 * banned nor pending approval. A key made in an organization works only while
 * the user is still a member: losing the membership refuses the key instead of
 * quietly acting in the personal scope.
 */
export async function resolveApiKey(
  store: ApiKeyStore,
  plaintext: string,
  now: Date = new Date(),
): Promise<ApiKeyResolution> {
  if (!plaintext.startsWith(API_KEY_PREFIX)) return { ok: false, status: 401 };
  if (!(await store.keysEnabled())) return { ok: false, status: 401 };
  const record = await store.findKey(await defaultKeyHasher(plaintext));
  if (!record || !recordUsable(record, now)) return { ok: false, status: 401 };
  const identity = identityFromRecord(record);
  if (!identity) return { ok: false, status: 401 };
  const user = await store.findUser(identity.userId);
  if (!user) return { ok: false, status: 401 };
  if (userUnavailable(user, now)) return { ok: false, status: 403, reason: "account-unavailable" };
  if (identity.organizationId && !(await store.isMember(identity.organizationId, user.id))) {
    return { ok: false, status: 403, reason: "organization" };
  }
  const last = time(record.lastRequest);
  if (last === null || now.getTime() - last >= TOUCH_INTERVAL_MS) {
    // Bookkeeping only: a failed write never fails the request.
    void store.touch(identity.keyId, now).catch(() => undefined);
  }
  return { ok: true, identity, user };
}

/** The subset of Better Auth's AuthContext the store uses. */
export interface ApiKeyAuthContext {
  adapter: {
    findOne<T>(options: { model: string; where: Array<{ field: string; value: string }> }): Promise<T | null>;
    update<T>(options: { model: string; where: Array<{ field: string; value: string }>; update: Record<string, unknown> }): Promise<T | null>;
  };
  internalAdapter: { findUserById(id: string): Promise<unknown> };
}

export function contextApiKeyStore(
  context: ApiKeyAuthContext,
  keysEnabled: () => Promise<boolean>,
): ApiKeyStore {
  return {
    keysEnabled,
    findKey: (hashedKey) =>
      context.adapter.findOne<ApiKeyRecord>({ model: API_KEY_TABLE_NAME, where: [{ field: "key", value: hashedKey }] }),
    findUser: async (id) => ((await context.internalAdapter.findUserById(id)) as ApiKeyUser | null) ?? null,
    isMember: async (organizationId, userId) =>
      (await context.adapter.findOne<{ id: string }>({
        model: "member",
        where: [
          { field: "organizationId", value: organizationId },
          { field: "userId", value: userId },
        ],
      })) !== null,
    organizationIdOf: async ({ model, field, value }) => {
      const row = await context.adapter.findOne<{ id: string; organizationId?: string }>({ model, where: [{ field, value }] });
      return (model === "organization" ? row?.id : row?.organizationId) ?? null;
    },
    touch: async (keyId, at) => {
      await context.adapter.update({ model: API_KEY_TABLE_NAME, where: [{ field: "id", value: keyId }], update: { lastRequest: at } });
    },
  };
}

/** The session record of a key-authenticated request, as both surfaces build it. */
export function apiKeySessionRecord(identity: ApiKeyIdentity, expiresAt: Date): Record<string, unknown> {
  return {
    id: identity.keyId,
    userId: identity.userId,
    activeOrganizationId: identity.organizationId,
    expiresAt,
    apiKey: { id: identity.keyId, name: identity.name, tier: identity.tier, scopes: identity.scopes },
  };
}

interface HookContext {
  path?: string;
  headers?: Headers;
  request?: Request;
  context: object & { session?: unknown };
}

// The identity the gate resolved for a request, keyed by the context Better Auth
// shares between one request's hooks and endpoint.
const gateIdentities = new WeakMap<object, ApiKeyIdentity>();

/** The API key of the Better Auth session a hook or endpoint sees, if any. */
export function apiKeyOfSession(session: unknown): { id: string; name: string | null } | null {
  if (!isRecord(session) || !isRecord(session.session) || !isRecord(session.session.apiKey)) return null;
  const { id, name } = session.session.apiKey;
  return typeof id === "string" ? { id, name: typeof name === "string" ? name : null } : null;
}

/** The organization the API key of a Better Auth session is limited to, or null. */
function organizationOfKeySession(session: unknown): string | null {
  if (!apiKeyOfSession(session) || !isRecord(session) || !isRecord(session.session)) return null;
  const { activeOrganizationId } = session.session;
  return typeof activeOrganizationId === "string" ? activeOrganizationId : null;
}

function sessionExpiry(context: object): Date {
  const options = (context as { options?: { session?: { expiresIn?: number } } }).options;
  return new Date(Date.now() + (options?.session?.expiresIn ?? 604_800) * 1000);
}

/**
 * Runs ahead of the apiKey plugin on /api/auth/*. For a request carrying a
 * personal key it validates the key and the account, applies the key's
 * boundary and its organization, and answers `/get-session` itself with the key's session, including
 * its organization. Better Auth's own key endpoints that set access
 * (`/api-key/create`, `/api-key/update`) refuse HTTP callers: keys are issued
 * by `POST /account/api-keys`, which only the server can give a tier.
 */
export function apiKeyGatePlugin(settings: { keysEnabled: () => Promise<boolean> }): BetterAuthPlugin {
  return {
    id: "podokit-api-key-gate",
    hooks: {
      before: [
        {
          matcher: (ctx) => presentedApiKey(ctx.headers) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const key = presentedApiKey(ctx.headers);
            if (!key) return;
            const method = ctx.request?.method;
            const store = contextApiKeyStore(ctx.context as unknown as ApiKeyAuthContext, settings.keysEnabled);
            const resolution = await resolveApiKey(store, key);
            if (!resolution.ok) throw resolution.status === 401 ? invalidError() : forbiddenError(resolution.reason);
            const refusal = apiKeyRefusal(resolution.identity, { method, authPath: ctx.path });
            if (refusal) throw forbiddenError(refusal);
            const { path = "", body, query } = ctx as { path?: string; body?: unknown; query?: unknown };
            if (!(await staysInOrganization(store, resolution.identity, { path, body, query }))) {
              throw forbiddenError("organization");
            }
            gateIdentities.set(ctx.context, resolution.identity);
            if (ctx.path === "/get-session") {
              return { session: apiKeySessionRecord(resolution.identity, sessionExpiry(ctx.context)), user: resolution.user };
            }
            return undefined;
          }),
        },
        {
          matcher: (ctx) =>
            (ctx.path === "/api-key/create" || ctx.path === "/api-key/update") &&
            presentedApiKey(ctx.headers) === null &&
            Boolean((ctx as HookContext).request || ctx.headers),
          handler: createAuthMiddleware(async () => {
            throw forbiddenError("issue-through-account");
          }),
        },
      ],
    },
  };
}

/**
 * Runs after the apiKey plugin has turned the key into a session: gives that
 * session the key's organization as `activeOrganizationId` (null for a key made
 * outside one) and the key's id, name, tier, and scopes as `apiKey`, so
 * organization endpoints and the audit log see them. Lists of the user's
 * organizations and teams then answer only for the key's organization.
 */
export function apiKeySessionPlugin(): BetterAuthPlugin {
  return {
    id: "podokit-api-key-session",
    hooks: {
      before: [
        {
          matcher: (ctx) => gateIdentities.has(ctx.context),
          handler: createAuthMiddleware(async (ctx) => {
            const identity = gateIdentities.get(ctx.context);
            const session = (ctx.context as { session?: { session?: Record<string, unknown> } | null }).session;
            if (!identity || !session?.session || session.session.userId !== identity.userId) return;
            const expiresAt = session.session.expiresAt instanceof Date ? session.session.expiresAt : sessionExpiry(ctx.context);
            session.session = { ...session.session, ...apiKeySessionRecord(identity, expiresAt) };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ORGANIZATION_LISTS.has(ctx.path ?? "") && organizationOfKeySession(ctx.context.session) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const organizationId = organizationOfKeySession(ctx.context.session);
            const field = ORGANIZATION_LISTS.get(ctx.path ?? "");
            const rows = ctx.context.returned;
            if (!field || !Array.isArray(rows)) return undefined;
            return ctx.json(rows.filter((row) => isRecord(row) && row[field] === organizationId));
          }),
        },
      ],
    },
  };
}

/**
 * Better Auth's apiKey plugin configured for personal keys, between the gate
 * and the session plugin. A key in X-API-Key authenticates as its user; only
 * values with the personal prefix are read, so the static X-API-Key module's
 * keys pass through untouched.
 */
export function personalApiKeyPlugins(settings: { keysEnabled: () => Promise<boolean> }): BetterAuthPlugin[] {
  return [
    apiKeyGatePlugin(settings),
    apiKey({
      enableSessionForAPIKeys: true,
      customAPIKeyGetter: (ctx) => presentedApiKey(ctx.headers),
      defaultPrefix: API_KEY_PREFIX,
      // Show the prefix and six characters of the key in lists.
      startingCharactersConfig: { charactersLength: API_KEY_PREFIX.length + 6 },
      // Holds the key's organization, written only by the server.
      enableMetadata: true,
      // Per-key counting would cap every key at ten requests a day. The
      // rate-limit module limits API requests instead.
      rateLimit: { enabled: false },
    }),
    apiKeySessionPlugin(),
  ];
}
