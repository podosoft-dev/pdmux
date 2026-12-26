import type { VmProviderChange } from "@pdmux/mcp";

import { dto } from "../common/dto";
import type { FleetVmProviderTools } from "../mcp/connection-tools";
import { UpdateVmProviderDto } from "./dto/vm.dto";
import { providerPatch } from "./vm.http";
import type { VmProvidersService, VmProviderView } from "./vm-providers.service";

/** The provider changes as the MCP tools reach them: the rules and the service of the REST routes. */
export class VmProviderTools implements FleetVmProviderTools {
  constructor(private readonly providers: Pick<VmProvidersService, "update" | "removable" | "remove" | "test">) {}

  async update(scope: string, providerId: string, change: VmProviderChange): Promise<{ provider: VmProviderView; fields: string[] }> {
    const patch = providerPatch(dto(UpdateVmProviderDto, change));
    // ⚠ NEVER CONFIRMS: a key cannot, whatever it was given.
    return { provider: await this.providers.update(scope, providerId, patch, null), fields: Object.keys(patch) };
  }

  async removable(scope: string, providerId: string): Promise<{ id: string; name: string; baseUrl: string }> {
    const { id, name, config } = await this.providers.removable(scope, providerId);
    return { id, name, baseUrl: config.baseUrl };
  }

  remove(scope: string, providerId: string): Promise<{ id: string; name: string }> {
    return this.providers.remove(scope, providerId);
  }

  test(scope: string, providerId: string): Promise<VmProviderView> {
    return this.providers.test(scope, providerId);
  }
}
