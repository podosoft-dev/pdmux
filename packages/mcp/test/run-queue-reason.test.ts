import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createPdmuxMcpServer, type PdmuxFleetGateway } from "../src/index.js";

/** What the API sends for a queued run held back by its owner's limit (apps/api run-queued-reason.spec.ts). */
const QUEUED = { id: "run-9", status: "queued", revision: 3, queueReason: { code: "OWNER_LIMIT", limit: 5, open: 5 } };

async function connect() {
  // Only the two run reads are called; any other method would be a mistake in this test.
  const gateway = new Proxy({} as PdmuxFleetGateway, {
    get: (_target, name) => {
      if (name === "workflowRunGet") return async () => QUEUED;
      if (name === "workflowRunsList") return async () => ({ runs: [QUEUED] });
      return undefined;
    },
  });
  const server = createPdmuxMcpServer({ mode: "fleet", gateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier: "admin" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>): string => (result.content as { text: string }[])[0]?.text ?? "";

describe("[TC-PDAUTO-279] a queued run's reason reaches an agent", () => {
  it("gives the reason of workflow_run_get and workflow_runs_list as the API sent it", async () => {
    const client = await connect();
    expect(JSON.parse(text(await client.callTool({ name: "workflow_run_get", arguments: { runId: "run-9" } }))).queueReason).toEqual(QUEUED.queueReason);
    expect(JSON.parse(text(await client.callTool({ name: "workflow_runs_list", arguments: {} }))).runs[0].queueReason).toEqual(QUEUED.queueReason);
  });

  it("says in both tools' descriptions what queueReason is", async () => {
    const tools = (await (await connect()).listTools()).tools;
    for (const name of ["workflow_run_get", "workflow_runs_list"]) {
      const description = tools.find((tool) => tool.name === name)?.description ?? "";
      expect(description).toContain("queueReason");
      for (const code of ["OWNER_LIMIT", "WORKFLOW_LIMIT", "WORKFLOWS_OFF"]) expect(description).toContain(code);
    }
  });
});
