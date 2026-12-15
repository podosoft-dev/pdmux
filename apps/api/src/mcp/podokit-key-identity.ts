import { API_KEY_PREFIX, AppException } from "@podosoft/podokit-contracts";

import { verifyApiKey, type ApiKeyIdentity } from "../auth/api-keys";
import type { ApiKeyScopeRegistry } from "../core/services";
import { keyMayApprove, WORKFLOW_APPROVE_SCOPE } from "./approval-right";
import type { McpAuthorityService } from "./mcp-authority.service";
import { MCP_TIER_OF_KEY, minTier } from "./mcp-tier";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * A PodoKit personal API key (`pdk_…`, made on the account page) presented to `/mcp`, read as
 * a fleet credential: the same identity a `pdmux_usr_` token resolves to, so the same
 * per-fleet switch, tiers and tools apply. Kept here so the managed auth files stay as
 * PodoKit renders them.
 */

export { WORKFLOW_APPROVE_SCOPE };

export { MCP_TIER_OF_KEY };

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

  /** The rule the REST API asks too (`approval-right.ts`): the scope, while its giver still is a server administrator. */
  private async canApprove(key: ApiKeyIdentity): Promise<boolean> {
    return keyMayApprove(key, (userId) => this.authority.isServerAdmin(userId));
  }
}
