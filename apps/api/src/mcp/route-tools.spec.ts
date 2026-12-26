import { beforeAll, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer, type PdmuxMcpServerOptions } from "@pdmux/mcp";
import { startLiveApi } from "../testing/live-api";
import { CATEGORIES, ROUTE_TOOLS, type Entry } from "./route-tools.fixture";

/**
 * The routes the running server registers against the tools the MCP server lists: each route has
 * its tools, or a reason to have none (`route-tools.fixture.ts`).
 */

/** The routes with no tool and no good reason. Closing one, or finding one, changes this list. */
const MISSING = [
  "DELETE /account/profile-image",
  "DELETE /conversations/:id/outgoing/:outgoingId",
  "DELETE /hosts/:hostId/mcp-keys/:id",
  "DELETE /hosts/:hostId/tokens/:id",
  "DELETE /integrations/cloudflare",
  "DELETE /vm/providers/:providerId",
  "GET /ais/:key/uses",
  "GET /hosts/:hostId/mcp-keys",
  "GET /hosts/:hostId/tokens",
  "GET /http-connections/:id/stage-values",
  "GET /integrations/cloudflare",
  "GET /workflows/:workflowId/issues/moves",
  "GET /workflows/runs/:runId/steps/:stepId/conversation",
  "PATCH /vm/providers/:providerId",
  "POST /account/profile-image",
  "POST /hosts/:hostId/move",
  "POST /terminal/:hostId/sessions/picture",
  "POST /vm/providers/:providerId/test",
];

/** Routes the server has that the table does not name. */
const unlisted = (routes: readonly string[], table: Record<string, Entry>): string[] =>
  routes.filter((route) => !(route in table)).map((route) =>
    `${route}: add it to route-tools.fixture.ts with tool("<name>"), or none("<category>", "<why no tool>")`);

/** Lines of the table that name a route or a tool that is not there. */
function stale(routes: readonly string[], tools: readonly string[], table: Record<string, Entry>): string[] {
  return Object.entries(table).flatMap(([route, entry]) => {
    if (!routes.includes(route)) return [`${route}: the server has no such route, remove the line`];
    if (!("tools" in entry)) return [];
    if (entry.tools.length === 0) return [`${route}: the line names no tool`];
    return entry.tools.filter((name) => !tools.includes(name)).map((name) => `${route}: no tool is called ${name}`);
  });
}

/** Reasons of no known category, or that are no sentence. */
function badReasons(table: Record<string, Entry>): string[] {
  return Object.entries(table).flatMap(([route, entry]) => {
    if ("tools" in entry) return [];
    const known = (CATEGORIES as readonly string[]).includes(entry.none);
    const sentence = /^[A-Z].*\.$/.test(entry.because) && entry.because.split(" ").length >= 5;
    return [...(known ? [] : [`${route}: unknown category ${entry.none}`]), ...(sentence ? [] : [`${route}: the reason is not a sentence`])];
  });
}

/** Every tool a client can be listed: a host key's, and a fleet token's with the most it may hold. */
async function registeredTools(): Promise<string[]> {
  // Listing calls no gateway.
  const gateway = {} as never;
  const modes: PdmuxMcpServerOptions[] = [
    { mode: "host", gateway, hostLabel: "lab", canRun: true },
    { mode: "fleet", gateway, scopeLabel: "lab", origin: "https://pdmux.example.test", tier: "admin", canApprove: true },
  ];
  const names = new Set<string>();
  for (const options of modes) {
    const client = new Client({ name: "route-tools", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([createPdmuxMcpServer(options).connect(serverSide), client.connect(clientSide)]);
    for (const tool of (await client.listTools()).tools) names.add(tool.name);
    await client.close();
  }
  return [...names];
}

let routes: string[] = [];
let tools: string[] = [];

beforeAll(async () => {
  const api = await startLiveApi();
  routes = [...new Set(api.routes.map(({ method, path }) => `${method} ${path}`))];
  await api.stop();
  tools = await registeredTools();
}, 30_000);

describe("every REST route has an MCP tool or a reason", () => {
  it("[TC-PDMCP-567] names each route of the server in the table, and the missing ones here", () => {
    expect(routes.length).toBeGreaterThan(300);
    expect(unlisted(routes, ROUTE_TOOLS)).toEqual([]);
    expect(Object.entries(ROUTE_TOOLS).flatMap(([route, entry]) => ("none" in entry && entry.none === "missing" ? [route] : [])).sort()).toEqual(MISSING);
  });

  it("[TC-PDMCP-567] fails for a route in neither form, naming it and what to do", () => {
    expect(unlisted(["GET /old", "POST /new"], { "GET /old": { tools: ["a"] } })).toEqual([
      `POST /new: add it to route-tools.fixture.ts with tool("<name>"), or none("<category>", "<why no tool>")`,
    ]);
  });

  it("[TC-PDMCP-568] names only routes and tools that exist", () => {
    expect(tools.length).toBeGreaterThan(150);
    expect(stale(routes, tools, ROUTE_TOOLS)).toEqual([]);
  });

  it("[TC-PDMCP-568] fails for a line whose route or tool is gone", () => {
    expect(stale(["GET /a", "GET /b"], ["kept"], {
      "GET /a": { tools: ["kept", "renamed"] }, "GET /b": { tools: [] }, "GET /gone": { tools: ["kept"] },
    })).toEqual([
      "GET /a: no tool is called renamed",
      "GET /b: the line names no tool",
      "GET /gone: the server has no such route, remove the line",
    ]);
  });

  it("[TC-PDMCP-569] gives every route without a tool a known category and a sentence", () => {
    expect(badReasons(ROUTE_TOOLS)).toEqual([]);
  });

  it("[TC-PDMCP-569] fails for an unknown category or a reason that is no sentence", () => {
    expect(badReasons({
      "GET /a": { none: "later" as never, because: "Somebody will write this one later." },
      "GET /b": { none: "demo", because: "demo" },
    })).toEqual(["GET /a: unknown category later", "GET /b: the reason is not a sentence"]);
  });
});
