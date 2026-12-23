import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ISSUE_PROJECT_LIMITS } from "@pdmux/core";
import { expect, it } from "vitest";
import { createPdmuxMcpServer, type PdmuxFleetGateway } from "../src/index.js";

it("[TC-PDAUTO-753] the workflow tools describe the list of repositories, its limits and what land base needs", async () => {
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: {} as PdmuxFleetGateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier: "operate" });
  const [toServer, toClient] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "projects", version: "1.0.0" });
  await Promise.all([server.connect(toClient), client.connect(toServer)]);
  try {
    const { tools } = await client.listTools();
    for (const name of ["workflow_create", "workflow_update"]) {
      const schema = JSON.stringify(tools.find((tool) => tool.name === name)?.inputSchema);
      for (const phrase of [
        `1 to ${ISSUE_PROJECT_LIMITS.projects} rows { project, base`, `at most ${ISSUE_PROJECT_LIMITS.check} characters`, "ISSUE_PROJECT_CHECK_REQUIRED",
        "Without land a row with a check lands on base and a row without one stops at a pull request", "nodes.find.output.repository.base",
        "projectErrors", "projectsNotLooked", "ISSUE_PROJECTS_FAILED", "ISSUE_PROJECT_NOT_LISTED", "ISSUE_PROJECT_OFF",
      ]) expect(schema, `${name}: ${phrase}`).toContain(phrase);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
