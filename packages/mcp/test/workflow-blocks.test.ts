import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseWorkflow } from "@pdmux/core";
import { expect, it, vi } from "vitest";
import { createPdmuxMcpServer, type PdmuxFleetGateway } from "../src/index.js";

/** Use the published example so the tools and the documentation cannot drift apart. */
const section = readFileSync(new URL("../../../docs/WORKFLOWS.md", import.meta.url), "utf8")
  .split("### 2.2 Reusing steps in one workflow")[1]?.split("## 3. Node types")[0] ?? "";
const example = JSON.parse(section.split("```json")[1]?.split("```")[0] ?? "null") as Record<string, unknown>;

it("[TC-PDAUTO-705] describes and forwards local blocks in the existing workflow tools", async () => {
  const parsed = parseWorkflow(example);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  expect(parsed.definition.nodes.map((node) => node.id)).toEqual(["start", "first__tell", "second__tell"]);
  const gateway = {
    workflowCreate: vi.fn(async () => ({ id: "w" })),
    workflowUpdate: vi.fn(async () => ({ id: "w" })),
    workflowTrace: vi.fn(async () => ({ trace: { visits: [] } })),
    workflowExport: vi.fn(async () => parsed.source),
  };
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: gateway as unknown as PdmuxFleetGateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier: "operate" });
  const [toServer, toClient] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "blocks", version: "1.0.0" });
  await Promise.all([server.connect(toClient), client.connect(toServer)]);
  try {
    const { tools } = await client.listTools();
    for (const name of ["workflow_create", "workflow_update", "workflow_trace"]) {
      const schema = JSON.stringify(tools.find((tool) => tool.name === name)?.inputSchema);
      for (const phrase of ["blocks", "block.call", "entry", "exits", "{{ block.why }}", "outputs", "200 nodes and 400 edges", "300 nodes and 600 edges"]) {
        expect(schema, name).toContain(phrase);
        expect(section.replace(/\s+/g, " ")).toContain(phrase);
      }
    }
    expect(tools.find((tool) => tool.name === "workflow_export")?.description).toContain("block.call");

    const created = await client.callTool({ name: "workflow_create", arguments: { definition: example } });
    expect(created.isError).toBeFalsy();
    expect(gateway.workflowCreate).toHaveBeenCalledWith({ definition: example });
    const exported = await client.callTool({ name: "workflow_export", arguments: { workflowId: "w" } });
    const definition = JSON.parse((exported.content as { text: string }[])[0]?.text ?? "null") as Record<string, unknown>;
    expect(definition).toEqual(parsed.source);
    expect(definition.blocks).toBeDefined();
    const edited = { ...definition, name: "Updated" };
    for (const name of ["workflow_trace", "workflow_update"]) {
      const result = await client.callTool({ name, arguments: { workflowId: "w", definition: edited } });
      expect(result.isError, name).toBeFalsy();
    }
    expect(gateway.workflowTrace).toHaveBeenCalledWith("w", { definition: edited });
    expect(gateway.workflowUpdate).toHaveBeenCalledWith("w", { definition: edited });
  } finally {
    await client.close();
  }
});
