import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import type { PdmuxFleetGateway, PdmuxGateway } from "../src/gateway.js";
import { REPO_FILE_OPERATE_TOOLS, REPO_FILE_READ_TOOLS } from "../src/repo-files.js";
import { createPdmuxMcpServer } from "../src/server.js";

const NINE = [...REPO_FILE_READ_TOOLS, ...REPO_FILE_OPERATE_TOOLS];

async function toolNames(server: ReturnType<typeof createPdmuxMcpServer>): Promise<string[]> {
  const client = new Client({ name: "test", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const { tools } = await client.listTools();
  return tools.map((tool) => tool.name);
}

const fleet = (tier: "read" | "operate" | "admin"): Promise<string[]> =>
  toolNames(createPdmuxMcpServer({ mode: "fleet", gateway: {} as PdmuxFleetGateway, scopeLabel: "lab", origin: "https://pdmux.example.test", tier }));

const doc = (name: string): string => readFileSync(new URL(`../../../docs/${name}`, import.meta.url), "utf8");

describe("the repository and file tools", () => {
  it("[TC-PDMCP-421] adds two tools to a read key and none to a host key", async () => {
    expect(REPO_FILE_READ_TOOLS).toEqual(["host_repo_graph", "host_repo_tree"]);
    expect((await fleet("read")).filter((name) => NINE.includes(name as (typeof NINE)[number]))).toEqual([...REPO_FILE_READ_TOOLS]);
    for (const tier of ["operate", "admin"] as const) {
      expect((await fleet(tier)).filter((name) => NINE.includes(name as (typeof NINE)[number]))).toEqual(NINE);
    }

    const host = await toolNames(createPdmuxMcpServer({ mode: "host", gateway: {} as PdmuxGateway, hostLabel: "build-01", canRun: true }));
    expect(host.length).toBeGreaterThan(0);
    expect(host.filter((name) => NINE.includes(name as (typeof NINE)[number]))).toEqual([]);
  });

  it("[TC-PDMCP-449] says in the file transfer document why transfers are not tools", () => {
    const text = doc("FILE-TRANSFERS.md").replace(/\s+/g, " ");
    expect(text).toContain("File transfers are not MCP tools.");
    expect(text).toContain("passes through the model's conversation");
  });

  it("[TC-PDMCP-457] documents each tool with its tier and confirmation", () => {
    const section = doc("MCP.md").split("## 18. A host's repositories and files")[1]?.split("\n## ")[0] ?? "";
    const rows = new Map(
      section.split("\n").filter((line) => line.startsWith("| `host_")).map((line) => {
        const [, name, tier, confirm] = line.split("|").map((cell) => cell.trim());
        return [name?.replaceAll("`", ""), [tier, confirm]];
      }),
    );

    expect([...rows.keys()]).toEqual(NINE);
    for (const name of NINE) {
      expect(rows.get(name)?.[0]).toBe((REPO_FILE_READ_TOOLS as readonly string[]).includes(name) ? "read" : "operate");
    }
    expect(rows.get("host_file_write")?.[1]).toBe("when a file is there");
    expect(rows.get("host_file_delete")?.[1]).toBe("yes");
  });
});
