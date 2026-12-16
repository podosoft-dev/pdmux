import { Elysia, t } from "elysia";
import { APIError } from "better-auth/api";
import { API_KEY_TABLE_NAME } from "@better-auth/api-key";
import {
  API_KEY_TIERS,
  AppException,
  type ApiKeyScope,
  type ApiKeyView,
  type CreatedApiKey,
} from "@podosoft/podokit-contracts";
import type { ApiKeyScopeRegistry, ElysiaPlugin } from "../core/services";
import {
  apiKeyAllowsOrganization,
  apiKeyForbidden,
  apiKeyPermissions,
  organizationOf,
  scopesOf,
  tierOf,
  type ApiKeyIdentity,
  type ApiKeyMetadata,
  type ApiKeyPermissions,
  type ApiKeyRecord,
} from "./api-key-policy";
import { getAuth } from "./auth-provider";
import { defaultApiKeyResolver, rolesOf, type ApiKeyResolver, type AuthService } from "./auth.service";

export {
  API_KEY_HEADER,
  API_KEY_PREFIX,
  presentedApiKey,
  type ApiKeyIdentity,
  type ApiKeyPermissions,
} from "./api-key-policy";

/** Stable error codes of the personal API key routes. */
export const API_KEY_NOT_FOUND = "API_KEY_NOT_FOUND" as const;
export const API_KEY_SCOPE_UNKNOWN = "API_KEY_SCOPE_UNKNOWN" as const;
export const API_KEYS_DISABLED = "API_KEYS_DISABLED" as const;

/** Better Auth's limits on key names and lifetimes. */
export const API_KEY_NAME_MAX_LENGTH = 32;
export const API_KEY_MAX_EXPIRES_IN_DAYS = 365;

/**
 * Validates a personal API key received some other way than `X-API-Key`, such
 * as `Authorization: Bearer <key>` on an MCP endpoint, and returns who it
 * stands for. Null when the key is unknown, disabled, expired, has no tier, or
 * keys are turned off. Throws `API_KEY_FORBIDDEN` (403) when the key is valid
 * but its account is banned or pending, or the user has left the key's
 * organization. Apply the tier and scopes to the request yourself.
 */
export async function verifyApiKey(
  plaintext: string,
  resolve: ApiKeyResolver = defaultApiKeyResolver,
): Promise<ApiKeyIdentity | null> {
  const resolution = await resolve(plaintext);
  if (resolution.ok) return resolution.identity;
  if (resolution.status === 403) throw apiKeyForbidden(resolution.reason);
  return null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The listed form of a stored key. */
export function apiKeyView(record: ApiKeyRecord): ApiKeyView {
  return {
    id: record.id,
    name: record.name ?? null,
    start: record.start ?? null,
    tier: tierOf(record.permissions),
    scopes: scopesOf(record.permissions),
    organizationId: organizationOf(record.metadata),
    enabled: record.enabled !== false,
    createdAt: iso(record.createdAt) ?? new Date(0).toISOString(),
    expiresAt: iso(record.expiresAt),
    lastRequest: iso(record.lastRequest),
  };
}

export interface ApiKeyRequest {
  name: string;
  tier: (typeof API_KEY_TIERS)[number];
  scopes?: string[];
  expiresInDays?: number;
}

/**
 * The scopes a request asks for, checked: each must be registered, and an
 * `adminOnly` one needs an administrator. An `admin` tier needs one too.
 */
export function checkedApiKeyRequest(
  request: ApiKeyRequest,
  registry: ApiKeyScopeRegistry,
  isAdmin: boolean,
): string[] {
  if (request.tier === "admin" && !isAdmin) {
    throw new AppException("ADMIN_REQUIRED", "Only an administrator can create an admin API key.", 403);
  }
  const scopes = [...new Set(request.scopes ?? [])];
  for (const id of scopes) {
    const scope = registry.get(id);
    if (!scope) throw new AppException(API_KEY_SCOPE_UNKNOWN, `Unknown API key scope: ${id}`, 400, { scope: id });
    if (scope.adminOnly && !isAdmin) {
      throw new AppException("ADMIN_REQUIRED", `Only an administrator can grant the ${id} scope.`, 403, { scope: id });
    }
  }
  return scopes;
}

interface KeyAdapter {
  findOne<T>(options: { model: string; where: Array<{ field: string; value: string }> }): Promise<T | null>;
  findMany<T>(options: {
    model: string;
    where: Array<{ field: string; value: string }>;
    sortBy?: { field: string; direction: "asc" | "desc" };
  }): Promise<T[]>;
  delete(options: { model: string; where: Array<{ field: string; value: string }> }): Promise<void>;
}

/** A stored key with its plaintext, as creating one returns it. */
export interface CreatedApiKeyRecord extends ApiKeyRecord {
  key: string;
}

export interface NewApiKey {
  name: string;
  userId: string;
  permissions: ApiKeyPermissions;
  metadata: ApiKeyMetadata;
  /** Seconds until the key expires; none for a key that does not. */
  expiresIn?: number;
}

/** Where the routes keep keys. `betterAuthApiKeys()` is the app's. */
export interface ApiKeyRepository {
  list(userId: string): Promise<ApiKeyRecord[]>;
  find(id: string): Promise<ApiKeyRecord | null>;
  create(key: NewApiKey): Promise<CreatedApiKeyRecord>;
  remove(id: string): Promise<void>;
}

// The apiKey plugin's server-side create. auth.ts types its plugin list as
// BetterAuthPlugin[], so the endpoint is not on the inferred API type.
interface ApiKeyCreator {
  createApiKey(options: { body: NewApiKey }): Promise<CreatedApiKeyRecord>;
}

/** Keys in Better Auth's `apikey` table, created through its apiKey plugin. */
export function betterAuthApiKeys(): ApiKeyRepository {
  const adapter = async (): Promise<KeyAdapter> => (await getAuth().$context).adapter as unknown as KeyAdapter;
  return {
    list: async (userId) =>
      (await adapter()).findMany<ApiKeyRecord>({
        model: API_KEY_TABLE_NAME,
        where: [{ field: "referenceId", value: userId }],
        sortBy: { field: "createdAt", direction: "desc" },
      }),
    find: async (id) => (await adapter()).findOne<ApiKeyRecord>({ model: API_KEY_TABLE_NAME, where: [{ field: "id", value: id }] }),
    create: async (key) => {
      try {
        // Without request headers this is a server call, the only kind that
        // may set permissions and metadata.
        return await (getAuth().api as unknown as ApiKeyCreator).createApiKey({ body: key });
      } catch (error) {
        if (error instanceof APIError && error.statusCode < 500) {
          throw new AppException("API_KEY_REJECTED", error.message, error.statusCode);
        }
        throw error;
      }
    },
    remove: async (id) => {
      await (await adapter()).delete({ model: API_KEY_TABLE_NAME, where: [{ field: "id", value: id }] });
    },
  };
}

export interface ApiKeyRoutesOptions {
  auth: Pick<AuthService, "requireSession" | "requireInteractiveSession">;
  /** Whether keys are turned on: the `apiKey` feature flag. */
  enabled: () => Promise<boolean>;
  scopes: ApiKeyScopeRegistry;
  keys?: ApiKeyRepository;
}

/**
 * `GET /account/api-key-scopes`, and listing, creating, and revoking the
 * current user's keys at `/account/api-keys`. Creating and revoking need a
 * session a person signed in to: a key never mints or revokes a key.
 */
export function apiKeyRoutes({ auth, enabled, scopes, keys = betterAuthApiKeys() }: ApiKeyRoutesOptions): ElysiaPlugin {
  const assertEnabled = async (): Promise<void> => {
    if (!(await enabled())) throw new AppException(API_KEYS_DISABLED, "This feature is disabled.", 404);
  };

  return new Elysia({ name: "podokit.auth.api-keys" })
    .get("/account/api-key-scopes", async ({ request }): Promise<ApiKeyScope[]> => {
      await auth.requireSession(request);
      return scopes.list();
    }, {
      detail: {
        tags: ["account"],
        summary: "List the scopes an API key can carry",
        description: "The application's registered scopes. `adminOnly` scopes can be granted only by an administrator.",
      },
    })
    .get("/account/api-keys", async ({ request }): Promise<ApiKeyView[]> => {
      await assertEnabled();
      const session = await auth.requireSession(request);
      const listed = (await keys.list(session.user.id)).map(apiKeyView);
      // A key made in an organization sees only the keys of that organization.
      return listed.filter(({ organizationId }) => apiKeyAllowsOrganization(session.apiKey, organizationId));
    }, {
      detail: { tags: ["account"], summary: "List your API keys", description: "The keys themselves are never returned." },
    })
    .post("/account/api-keys", async ({ request, body, set }): Promise<CreatedApiKey> => {
      await assertEnabled();
      const session = await auth.requireInteractiveSession(request);
      const granted = checkedApiKeyRequest(body, scopes, rolesOf(session.user).includes("admin"));
      const active = session.session.activeOrganizationId;
      const created = await keys.create({
        name: body.name,
        userId: session.user.id,
        permissions: apiKeyPermissions(body.tier, granted),
        metadata: { organizationId: typeof active === "string" && active !== "" ? active : null },
        ...(body.expiresInDays === undefined ? {} : { expiresIn: body.expiresInDays * 24 * 60 * 60 }),
      });
      set.status = 201;
      return { ...apiKeyView(created), key: created.key };
    }, {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: API_KEY_NAME_MAX_LENGTH }),
        tier: t.Union(API_KEY_TIERS.map((tier) => t.Literal(tier))),
        scopes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 64 }), { maxItems: 100 })),
        expiresInDays: t.Optional(t.Integer({ minimum: 1, maximum: API_KEY_MAX_EXPIRES_IN_DAYS })),
      }),
      detail: {
        tags: ["account"],
        summary: "Create an API key",
        description:
          "Needs a signed-in session, not an API key. `admin` tier and `adminOnly` scopes need an administrator. " +
          "The key acts in the session's active organization, if any. The response holds the key once.",
      },
    })
    .delete("/account/api-keys/:id", async ({ request, params, set }) => {
      await assertEnabled();
      const session = await auth.requireInteractiveSession(request);
      const record = await keys.find(params.id);
      if (!record || record.referenceId !== session.user.id) {
        throw new AppException(API_KEY_NOT_FOUND, "API key not found.", 404);
      }
      await keys.remove(record.id);
      set.status = 204;
    }, {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 255 }) }),
      detail: { tags: ["account"], summary: "Revoke one of your API keys", description: "Needs a signed-in session, not an API key." },
    });
}
