import { betterAuthApiKeys } from "../auth/api-keys";
import { featureFlags } from "../auth/auth-config-store";
import { readFeatureFlags } from "../auth/feature-gate";
import type { ServiceRegistry } from "../core/services";
import { keyNow } from "../key-permissions/key-now";
import type { PermissionKey } from "../key-permissions/key-permissions.service";
import { McpAuthorityService } from "../mcp/mcp-authority.service";
import { UserMcpKey } from "../mcp/user-mcp-key.entity";
import { NOTIFY_SERVICE } from "../notify/notifier.module";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { VM } from "../vm/vm.module-key";
import { WORKFLOWS } from "../workflows/workflow.module-key";
import { CloudflareTokenPlace } from "./cloudflare-token";
import { ConnectionHeaderPlace } from "./connection-header";
import { HostCredentialPlace } from "./host-credential";
import { NotificationTargetPlace } from "./notification-target";
import type { SecretRequestPlace } from "./secret-request-place";
import { SecretRequestsService, type AskingKey, type SecretRequestsDependencies } from "./secret-requests.service";
import { VmProviderPlace } from "./vm-provider-secret";
import { WorkflowWebhookPlace } from "./workflow-webhook";

/**
 * `SecretRequestsService` with the keys and the database of this server, and the kinds it knows.
 *
 * ⚠ SERVER ONLY. The desktop build swaps this file for `desktop/profile/excluded-modules.ts` (tools/desktop-build-profile.mjs):
 * no key and no MCP client of somebody else's reaches that app, and its person has the settings beside them. So the routes
 * and the tools import only types from the service.
 */
export function secretRequests(
  pdmux: Pick<PdmuxServices, "dataSource" | "httpConnections" | "cloudflare" | "hostCredentials" | "keyPermissions">,
  services: Pick<ServiceRegistry, "tryResolve">, more: { now?: () => number } = {},
): SecretRequestsService {
  const { dataSource, httpConnections } = pdmux;
  const authority = new McpAuthorityService(dataSource);
  // What another module has is resolved on use: it may be configured after this one.
  const places: SecretRequestPlace[] = [
    new ConnectionHeaderPlace(httpConnections),
    new NotificationTargetPlace(dataSource, () => services.tryResolve(NOTIFY_SERVICE) ?? null, (userId) => authority.isServerAdmin(userId)),
    new VmProviderPlace(() => services.tryResolve(VM)?.providers ?? null),
    new CloudflareTokenPlace(pdmux.cloudflare),
    new HostCredentialPlace(pdmux.hostCredentials),
    new WorkflowWebhookPlace(() => services.tryResolve(WORKFLOWS)?.service ?? null),
  ];
  return new SecretRequestsService({
    db: dataSource,
    places,
    keyWorks: keyWorks(pdmux),
    permissions: permissionsOf(pdmux),
    assertMayManage: (userId, organizationId) => authority.assertMayManageFleet({ userId, scopeId: organizationId, keyId: "", tier: "admin" }),
    organizationName: async (organizationId) => {
      const rows = (await dataSource.query('SELECT "name" FROM "organization" WHERE "id" = $1 LIMIT 1', [organizationId])) as { name: string }[];
      return rows[0]?.name ?? null;
    },
    ...more,
  });
}

/** ⚠ A KEY THAT WORKS HERE HAS THE ADMIN TIER, and a token of the Coding CLI access page can hold no permission. */
function permissionsOf({ keyPermissions }: Pick<PdmuxServices, "keyPermissions">): SecretRequestsDependencies["permissions"] {
  const asking = ({ credential, keyId, keyName, userId }: AskingKey): PermissionKey => ({ keyId, name: keyName, userId, tier: credential === "api-key" ? "admin" : null });
  return {
    require: (key, { permission, refusal }) => keyPermissions.require(asking(key), permission, refusal),
    holds: async (key, permission) => (await keyPermissions.held(asking(key))).some(({ name }) => name === permission),
  };
}

function keyWorks({ dataSource }: Pick<PdmuxServices, "dataSource">): SecretRequestsDependencies["keyWorks"] {
  return async ({ credential, keyId, userId, organizationId }) => {
    if (credential === "mcp-token") {
      const token = await dataSource.getRepository(UserMcpKey).findOneBy({ id: keyId, userId, organizationId });
      return token !== null && token.revokedAt === null && token.expiresAt.getTime() > Date.now() && token.tier === "admin";
    }
    const key = await keyNow(keyId, userId, { keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (id) => betterAuthApiKeys().find(id) });
    return key !== null && key.tier === "admin" && (key.organizationId ?? `personal:${key.userId}`) === organizationId;
  };
}
