import type { DestroyPlan, PdmuxConnectionGateway, VmProviderChange } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import type { CloudflareService } from "../integrations/cloudflare.service";
import type { VmProviderView } from "../vm/vm-providers.service";

/** The VM provider changes, given by the VM module (`vm/vm-provider-mcp.ts`). */
export interface FleetVmProviderTools {
  update(scope: string, providerId: string, change: VmProviderChange): Promise<{ provider: VmProviderView; fields: string[] }>;
  removable(scope: string, providerId: string): Promise<{ id: string; name: string; baseUrl: string }>;
  remove(scope: string, providerId: string): Promise<{ id: string; name: string }>;
  test(scope: string, providerId: string): Promise<VmProviderView>;
}

export type FleetCloudflareTools = Pick<CloudflareService, "get" | "disconnectable" | "removeConnection">;

type AuditEntry = { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> };

/** `settingsKey` is a hash over the stored secret, for the settings page's own save: no tool answers it. */
function shown({ settingsKey: _hash, ...provider }: VmProviderView): Omit<VmProviderView, "settingsKey"> {
  return provider;
}

/** The VM provider and Cloudflare routes of the settings page as tools: the same services and refusals. */
export class ApiConnectionTools implements PdmuxConnectionGateway {
  constructor(private readonly deps: {
    scope: string;
    providers: FleetVmProviderTools | null;
    cloudflareConnection: FleetCloudflareTools | null;
    administer: (tool: string) => Promise<void>;
    audit: (entry: AuditEntry) => void;
  }) {}

  private get providers(): FleetVmProviderTools {
    if (!this.deps.providers) throw Object.assign(new Error("This pdmux server has no VM providers"), { code: "VM_PROVIDERS_UNAVAILABLE" });
    return this.deps.providers;
  }

  private get connection(): FleetCloudflareTools {
    if (!this.deps.cloudflareConnection) throw Object.assign(new Error("This pdmux server has no Cloudflare connection"), { code: "CLOUDFLARE_UNAVAILABLE" });
    return this.deps.cloudflareConnection;
  }

  async providerUpdate(providerId: string, change: VmProviderChange): Promise<unknown> {
    await this.deps.administer("vm_provider_update");
    const { provider, fields } = await this.providers.update(this.deps.scope, providerId, change).catch((error: unknown) => {
      if (!(error instanceof AppException) || error.code !== "VM_PROVIDER_SECRET_REQUIRED") throw error;
      throw new AppException(error.code, "The address or the CA certificate changed, and the stored secret is not sent there. Nothing was changed. No tool takes a secret: a signed-in administrator changes it in the settings and enters the secret, or secret_request (kind vm-provider) makes a new provider with the new address", 400);
    });
    this.deps.audit({ tool: "vm_provider_update", target: { type: "vm-provider", id: provider.id, label: provider.name }, metadata: { fields, providerConfirmed: provider.confirmed } });
    return shown(provider);
  }

  async providerDeletePlan(providerId: string): Promise<DestroyPlan> {
    await this.deps.administer("vm_provider_delete");
    const provider = await this.providers.removable(this.deps.scope, providerId);
    this.deps.audit({ tool: "vm_provider_delete", target: { type: "vm-provider", id: provider.id, label: provider.name }, metadata: { dryRun: true, confirmed: false } });
    return {
      willDestroy: [{ type: "vm-provider", id: provider.id, label: provider.name, note: `the connection to ${provider.baseUrl} and its stored token secret; only a person who has the secret can make it again. No machine is touched` }],
      reversible: false,
      retryWith: { providerId, confirm: true },
    };
  }

  async providerDelete(providerId: string): Promise<unknown> {
    await this.deps.administer("vm_provider_delete");
    const removed = await this.providers.remove(this.deps.scope, providerId);
    this.deps.audit({ tool: "vm_provider_delete", target: { type: "vm-provider", id: removed.id, label: removed.name }, metadata: { dryRun: false, confirmed: true } });
    return removed;
  }

  async providerTest(providerId: string): Promise<unknown> {
    await this.deps.administer("vm_provider_test");
    const provider = await this.providers.test(this.deps.scope, providerId);
    this.deps.audit({ tool: "vm_provider_test", target: { type: "vm-provider", id: provider.id, label: provider.name }, metadata: { lastErrorCode: provider.lastErrorCode } });
    return shown(provider);
  }

  /** As `GET /integrations/cloudflare`: whoever acts in this scope reads it. */
  async cloudflare(): Promise<unknown> {
    return (await this.connection.get(this.deps.scope)) ?? { connected: false };
  }

  async cloudflareDisconnectPlan(): Promise<DestroyPlan> {
    await this.deps.administer("cloudflare_disconnect");
    const { row, connectors } = await this.connection.disconnectable(this.deps.scope);
    this.deps.audit({ tool: "cloudflare_disconnect", target: { type: "integration", label: "cloudflare" }, metadata: { dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "integration", label: "cloudflare", note: `the connection for ${row.config.baseDomain} and its stored token; only a person can enter one again` },
        ...(connectors.length > 0 ? [{ type: "tunnel", count: connectors.length, note: "the hosts' tunnels are deleted at Cloudflare" }] : []),
      ],
      reversible: false,
      retryWith: { confirm: true },
    };
  }

  async cloudflareDisconnect(): Promise<unknown> {
    await this.deps.administer("cloudflare_disconnect");
    const result = await this.connection.removeConnection(this.deps.scope);
    this.deps.audit({ tool: "cloudflare_disconnect", target: { type: "integration", label: "cloudflare" }, metadata: { dryRun: false, confirmed: true } });
    return result;
  }
}
