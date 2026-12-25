import type { AuthSession } from "../auth/auth.service";
import type { McpUserIdentity } from "./user-mcp-keys.service";

export type KeySessionIdentity = Pick<McpUserIdentity, "keyId" | "keyName" | "userId" | "organizationId" | "effectiveTier">;

const KEY_TIERS = { read: "read", operate: "write", admin: "admin" } as const;

/**
 * The session REST makes of a key, for a tool that calls what a route calls: the key's one scope, its person, and its
 * effective tier. ⚠ IT CARRIES `apiKey`, so nothing takes it for the person: no team share reaches it.
 */
export function keySession({ keyId, keyName, userId, organizationId, effectiveTier }: KeySessionIdentity, name: string | null): AuthSession {
  return {
    user: { id: userId, name: name ?? userId, email: null, role: effectiveTier === "admin" ? "admin" : "user" },
    session: { activeOrganizationId: organizationId.startsWith("personal:") ? null : organizationId },
    apiKey: { keyId, name: keyName, tier: KEY_TIERS[effectiveTier], scopes: [] },
  } as unknown as AuthSession;
}
