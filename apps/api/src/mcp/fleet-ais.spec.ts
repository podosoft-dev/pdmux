import { describe, expect, it } from "bun:test";

import { ApiFleetGateway } from "./fleet-gateway";

describe("[TC-PDAUTO-809] ais_list", () => {
  const gateway = (workflows: unknown): ApiFleetGateway => new ApiFleetGateway({ organizationId: "scope-1", effectiveTier: "read" } as never, { workflows } as never);

  it("[TC-PDAUTO-809] answers the AIs of the key's own scope, as the page has them", async () => {
    expect(await gateway({ ais: { list: async (scope: string) => [{ key: `of-${scope}` }] } }).ais()).toEqual({ ais: [{ key: "of-scope-1" }] });
  });

  it("[TC-PDAUTO-809] says so on a server that manages none", async () => {
    expect(await gateway({}).ais().catch((error: { code?: string }) => error.code)).toBe("WORKFLOWS_UNAVAILABLE");
  });
});
