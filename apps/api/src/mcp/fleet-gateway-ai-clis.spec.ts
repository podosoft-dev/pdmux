import { describe, expect, it } from "bun:test";
import { ORG, OTHER_ORG } from "../host-credentials/host-credentials.fixture";
import { aiCliHarness } from "../ai-cli-installs/ai-cli-installs.fixture";
import { VERSIONS } from "../ai-cli-installs/vendor-answers.fixture";
import { ApiFleetGateway, type FleetWorkflowTools } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

describe("what an AI reads of the AI CLIs pdmux installs", () => {
  it("[TC-PDHOST-119] the versions and how they stand, of its own scope and of the host it asks for", async () => {
    const h = await aiCliHarness();
    try {
      const [a, b] = [await h.host(["build"]), await h.host(["build"])];
      await h.up(a);
      await h.set("claude", VERSIONS.claude, { tag: "build" });
      const read = async (organizationId: string, hostId?: string): Promise<unknown> => {
        const identity: McpUserIdentity = { keyId: "k", userId: "u", organizationId, tier: "read", effectiveTier: "read", keyName: "k", canApprove: false, credential: "mcp-token" };
        const hosts = { list: async () => [], get: async () => ({ id: hostId, label: "x" }) };
        const tools = { programs: { catalog: async () => [], list: async () => [] }, installs: h.service } as unknown as FleetWorkflowTools;
        const gateway = new ApiFleetGateway(identity, { hosts, workflows: tools } as never);
        return ((await gateway.aiPrograms(hostId)) as { managed: unknown }).managed;
      };
      const stands = [{ hostId: a, state: "installed", code: null, version: VERSIONS.claude }, { hostId: b, state: "waiting", code: null, version: null }];
      const managed = { programId: "claude", version: VERSIONS.claude, checkedBy: "signature" };
      expect(await read(ORG)).toEqual([{ ...managed, hosts: stands }]);
      expect(await read(ORG, b.toUpperCase())).toEqual([{ ...managed, hosts: [stands[1]!] }]);
      expect(await read(OTHER_ORG)).toEqual([]);
    } finally {
      await h.close();
    }
  });
});
