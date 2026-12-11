import { API_KEY_PREFIX, AppException, type ApiKeyTier } from "@podosoft/podokit-contracts";

import { verifyApiKey, type ApiKeyIdentity } from "../auth/api-keys";
import type { ApiKeyScopeRegistry } from "../core/services";
import type { McpAuthorityService } from "./mcp-authority.service";
import { minTier, type McpTier } from "./mcp-tier";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * A PodoKit personal API key (`pdk_…`, made on the account page) presented to `/mcp`, read as
 * a fleet credential: the same identity a `pdmux_usr_` token resolves to, so the same
 * per-fleet switch, tiers and tools apply. Kept here so the managed auth files stay as
 * PodoKit renders them.
 */

/**
 * The scope that lets a key answer workflow approvals. Only a server administrator can give it
 * (`adminOnly`), and it counts only while the key's person still is one.
 */
export const WORKFLOW_APPROVE_SCOPE = "workflow:approve";

/**
 * A key's PodoKit tier as an MCP tier. `write` is `operate`: both mean "changes things, but
 * not the administration". The fleet ceiling still caps all three (`McpAuthorityService`).
 */
export const MCP_TIER_OF_KEY: Readonly<Record<ApiKeyTier, McpTier>> = { read: "read", write: "operate", admin: "admin" };

export type PodokitKeyVerifier = (plaintext: string) => Promise<ApiKeyIdentity | null>;

export function looksLikePodokitKey(plaintext: string): boolean {
  return plaintext.startsWith(API_KEY_PREFIX) && plaintext.length > API_KEY_PREFIX.length;
}

/** The app scopes pdmux offers on the account page, and the label each is shown with. */
export function registerPdmuxKeyScopes(registry: ApiKeyScopeRegistry): void {
  registry.register({ id: WORKFLOW_APPROVE_SCOPE, labelKey: "workflows.scopes.approve", adminOnly: true });
}

export class PodokitKeyIdentities {
  constructor(
    private readonly authority: Pick<McpAuthorityService, "ceilingFor" | "isServerAdmin">,
    private readonly verify: PodokitKeyVerifier = verifyApiKey,
  ) {}

  /**
   * Plaintext -> the fleet it speaks for, at the authority its person has NOW, or null.
   *
   * ⚠ NULL FOR EVERY REFUSAL, A 403 INCLUDED. PodoKit tells a banned account, a pending one
   * and a person who left the key's organization apart (`API_KEY_FORBIDDEN`), as its REST
   * routes should. This endpoint answers all of them 401, as it does for a `pdmux_usr_`
   * token: telling them apart tells whoever holds a leaked key what changed. A failure to
   * read (the database) still throws, so an outage never reads as "not a key".
   *
   * ⚠ THE CEILING IS THE SAME ONE A `pdmux_usr_` TOKEN GETS, recomputed on every call: a key
   * made by an administrator who has since been demoted reaches only what they can now.
   */
  async authenticate(plaintext: string): Promise<McpUserIdentity | null> {
    if (!looksLikePodokitKey(plaintext)) return null;
    let key: ApiKeyIdentity | null;
    try {
      key = await this.verify(plaintext);
    } catch (error: unknown) {
      if (error instanceof AppException && error.statusCode === 403) return null;
      throw error;
    }
    if (!key) return null;
    const organizationId = key.organizationId ?? `personal:${key.userId}`;
    const ceiling = await this.authority.ceilingFor(key.userId, organizationId);
    if (ceiling === null) return null;
    const tier = MCP_TIER_OF_KEY[key.tier];
    return {
      keyId: key.keyId,
      userId: key.userId,
      organizationId,
      tier,
      effectiveTier: minTier(tier, ceiling),
      keyName: key.name ?? key.keyId,
      canApprove: await this.canApprove(key),
      credential: "api-key",
    };
  }

  /**
   * ⚠ THE SCOPE IS NOT ENOUGH: ITS GIVER MUST STILL BE A SERVER ADMINISTRATOR. PodoKit refuses
   * the scope to anyone else when the key is made, but the key outlives that moment, and
   * `verifyApiKey` hands back the stored scopes without the role. So the role is read again on
   * every call, as `AuthService.requireScope()` does on REST and as the tier ceiling does here:
   * a key of somebody who has since been demoted stops deciding at once, and decides again if
   * they are made an administrator again.
   */
  private async canApprove(key: ApiKeyIdentity): Promise<boolean> {
    if (!key.scopes.includes(WORKFLOW_APPROVE_SCOPE)) return false;
    return this.authority.isServerAdmin(key.userId);
  }
}
