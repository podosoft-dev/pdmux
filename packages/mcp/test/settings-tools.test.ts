import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import type { PdmuxFleetGateway } from "../src/gateway.js";
import { createPdmuxMcpServer, type PdmuxTier } from "../src/server.js";

/**
 * The tools that change fleet settings, AI programs, AIs and a person's screens, as a client sees them.
 * What the server itself refuses and stores is tested beside the gateway, in `apps/api/src/mcp`.
 */

const READ = ["fleet_settings_get", "vm_provider_catalog", "preferences_get", "workflow_groups_list"];
const OPERATE = ["workflow_step_output", "workflow_cleanup_stop", "layout_create", "layout_update", "layout_delete", "host_widgets_set", "language_set", "notifications_list"];
const ADMIN = ["fleet_settings_set", "ai_program_create", "ai_program_update", "ai_program_delete", "ai_create", "ai_update", "ai_delete", "ai_rested"];
const PLAN = { willDestroy: [{ type: "host", id: "stale", label: "Stale hosts" }], reversible: false, retryWith: { confirm: true } };

/** Answers every method, and writes down which were asked with what. A `…Plan` method answers a plan. */
function recording(): { gateway: PdmuxFleetGateway; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const gateway = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => {
      if (typeof key !== "string" || key === "then") return undefined;
      return async (...args: unknown[]) => {
        calls.push([key, ...args]);
        return key.endsWith("Plan") ? PLAN : { ok: true };
      };
    },
  }) as unknown as PdmuxFleetGateway;
  return { gateway, calls };
}

async function connect(tier: PdmuxTier) {
  const { gateway, calls } = recording();
  const server = createPdmuxMcpServer({ mode: "fleet", gateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { refused: result.isError === true, text: (result.content as Array<{ text: string }>)[0]?.text ?? "" };
  };
  const tools = async (): Promise<string[]> => (await client.listTools()).tools.map((tool) => tool.name);
  return { client, call, calls, tools };
}

describe("[TC-PDMCP-291] a read token is given no tool that changes a screen", () => {
  it("[TC-PDMCP-291] lists the reading tool only", async () => {
    const names = await (await connect("read")).tools();
    expect(names).toContain("preferences_get");
    for (const name of ["layout_create", "layout_update", "layout_delete", "host_widgets_set", "language_set"]) expect(names).not.toContain(name);
  });
});

describe("[TC-PDMCP-294] a read token is given no notices", () => {
  it("[TC-PDMCP-294] has no notifications_list, and operate has", async () => {
    expect(await (await connect("read")).tools()).not.toContain("notifications_list");
    expect(await (await connect("operate")).tools()).toContain("notifications_list");
  });
});

describe("[TC-PDMCP-296] no tool links Telegram or presses a notice's button", () => {
  it("[TC-PDMCP-296] offers none at the admin tier", async () => {
    const names = await (await connect("admin")).tools();
    expect(names.filter((name) => /telegram|notice_|notification_(answer|press|action)/.test(name))).toEqual([]);
    expect(names.filter((name) => name.startsWith("notifications_"))).toEqual(["notifications_list"]);
  });
});

describe("[TC-PDMCP-298] a read token is given no command output", () => {
  it("[TC-PDMCP-298] has no workflow_step_output or workflow_cleanup_stop", async () => {
    const names = await (await connect("read")).tools();
    expect(names).not.toContain("workflow_step_output");
    expect(names).not.toContain("workflow_cleanup_stop");
  });
});

describe("[TC-PDMCP-266] an item the settings do not have is refused", () => {
  it("[TC-PDMCP-266] refuses the call before the server sees it", async () => {
    const { call, calls } = await connect("admin");
    const answer = await call("fleet_settings_set", { heartbeatSec: 5, heartbeatSeconds: 9 });
    expect(answer.refused).toBe(true);
    expect(answer.text).toContain("heartbeatSeconds");
    expect(calls).toEqual([]);
  });
});

describe("[TC-PDMCP-299] what deletes or stops is not done without confirm", () => {
  it.each([
    ["workflow_cleanup_stop", { runId: "11111111-1111-4111-8111-111111111111" }, "workflowCleanupStop"],
    ["layout_delete", { name: "layout-1" }, "layoutDelete"],
    ["fleet_settings_set", { staleHostRetentionDays: 3 }, "fleetSettingsSet"],
    ["ai_delete", { key: "top" }, "aiDelete"],
    ["ai_update", { key: "top", enabled: false }, "aiUpdate"],
  ] as const)("[TC-PDMCP-299] %s shows the plan first and acts on confirm", async (tool, args, method) => {
    const { call, calls } = await connect("admin");
    const planned = JSON.parse((await call(tool, args)).text) as { willDestroy: unknown[] };
    expect(planned.willDestroy).toHaveLength(1);
    expect(calls.map(([name]) => name)).toEqual([`${method}Plan`]);
    await call(tool, { ...args, confirm: true });
    expect(calls.at(-1)?.[0]).toBe(method);
  });
});

describe("[TC-PDMCP-304] every new tool is in the MCP document with its tier", () => {
  const doc = readFileSync(new URL("../../../docs/MCP.md", import.meta.url), "utf8");
  const rows = doc.split("\n").filter((line) => line.startsWith("|")).map((line) => line.split("|").map((cell) => cell.trim()));

  it.each([["read", READ], ["operate", OPERATE], ["admin", ADMIN]] as const)("[TC-PDMCP-304] has a table row for each %s tool that names that tier", (tier, names) => {
    // A row of a tool table: `| tools | tier | what they do |`.
    expect(names.filter((name) => !rows.some((cells) => cells[1]?.includes(`\`${name}\``) && cells[2] === tier))).toEqual([]);
  });

  it("[TC-PDMCP-304] registers those tools at those tiers", async () => {
    const [read, operate, admin] = await Promise.all((["read", "operate", "admin"] as const).map(async (tier) => (await connect(tier)).tools()));
    expect(READ.filter((name) => !read?.includes(name))).toEqual([]);
    expect(OPERATE.filter((name) => read?.includes(name) || !operate?.includes(name))).toEqual([]);
    expect(ADMIN.filter((name) => operate?.includes(name) || !admin?.includes(name))).toEqual([]);
  });
});

describe("[TC-PDMCP-307] a host key is given none of these", () => {
  it("[TC-PDMCP-307] lists no fleet-only tool on a host's server", async () => {
    const server = createPdmuxMcpServer({ mode: "host", gateway: recording().gateway as never, hostLabel: "build-01",
 canRun: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "contract", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => [...READ, ...OPERATE, ...ADMIN].includes(name))).toEqual([]);
  });
});
