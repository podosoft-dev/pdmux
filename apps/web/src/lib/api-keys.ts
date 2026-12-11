import type { ApiClient, ApiKeyScope, ApiKeyTier, ApiKeyView, CreatedApiKey } from "@podosoft/podokit-api-client";

export type { ApiKeyScope, ApiKeyTier, ApiKeyView, CreatedApiKey };

export interface NewApiKeyRequest {
  name: string;
  tier: ApiKeyTier;
  scopes: string[];
}

/** The signed-in user's keys from `GET /account/api-keys`. The keys themselves are never returned. */
export function listApiKeys(client: Pick<ApiClient, "get">): Promise<ApiKeyView[]> {
  return client.get<ApiKeyView[]>("/account/api-keys");
}

/** The scopes the application registered, from `GET /account/api-key-scopes`. */
export function listApiKeyScopes(client: Pick<ApiClient, "get">): Promise<ApiKeyScope[]> {
  return client.get<ApiKeyScope[]>("/account/api-key-scopes");
}

/** Creates a key; the response holds the key once. */
export function createApiKey(client: Pick<ApiClient, "post">, request: NewApiKeyRequest): Promise<CreatedApiKey> {
  return client.post<CreatedApiKey>("/account/api-keys", request);
}

export function revokeApiKey(client: Pick<ApiClient, "del">, id: string): Promise<void> {
  return client.del<void>(`/account/api-keys/${encodeURIComponent(id)}`);
}

/** Whether a role string names an administrator, as the API decides it. */
export function hasAdminRole(role: string | null | undefined): boolean {
  return (role ?? "").split(",").some((entry) => entry.trim() === "admin");
}

/** The tiers a user may give a key: `admin` only for an administrator. */
export function grantableTiers(isAdmin: boolean): ApiKeyTier[] {
  return isAdmin ? ["read", "write", "admin"] : ["read", "write"];
}

/** The scopes a user may give a key: `adminOnly` ones only for an administrator. */
export function grantableScopes(scopes: readonly ApiKeyScope[], isAdmin: boolean): ApiKeyScope[] {
  return scopes.filter((scope) => isAdmin || !scope.adminOnly);
}

/**
 * The message at a dotted catalog key, such as a scope's `labelKey`
 * ("workflows.scopes.approve"), or `fallback` when the catalog has none.
 */
export function messageAt(messages: unknown, key: string, fallback: string): string {
  let current: unknown = messages;
  for (const part of key.split(".")) {
    if (typeof current !== "object" || current === null) return fallback;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : fallback;
}
