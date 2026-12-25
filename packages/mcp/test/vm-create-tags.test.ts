import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createPdmuxMcpServer, type PdmuxFleetGateway, type VmCreateRequest } from "../src/index.js";

async function connect() {
  const asked: VmCreateRequest[] = [];
  const gateway = new Proxy({} as PdmuxFleetGateway, {
    get: (_target, name) => (name === "vmCreate" ? async (input: VmCreateRequest) => { asked.push(input); return { hostId: "h-vm" }; } : name === "vmCreatePlan" ? async () => null : undefined),
  });
  const server = createPdmuxMcpServer({ mode: "fleet", gateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier: "admin" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, asked };
}

describe("the tags of vm_create", () => {
  it("[TC-PDVM-046] go to the API as given, and are left out when none are", async () => {
    const { client, asked } = await connect();
    await client.callTool({ name: "vm_create", arguments: { label: "build-02", tags: ["worker", "gpu"] } });
    await client.callTool({ name: "vm_create", arguments: { label: "build-03" } });
    expect(asked).toEqual([{ label: "build-02", tags: ["worker", "gpu"] }, { label: "build-03" }]);
  });

  it("[TC-PDVM-044] with a space, too long or too many never reach the API", async () => {
    const { client, asked } = await connect();
    for (const tags of [["two words"], [""], ["x".repeat(33)], Array.from({ length: 33 }, (_, index) => `t${index}`)]) {
      expect((await client.callTool({ name: "vm_create", arguments: { label: "build-02", tags } })).isError).toBe(true);
    }
    expect(asked).toEqual([]);
  });
});
