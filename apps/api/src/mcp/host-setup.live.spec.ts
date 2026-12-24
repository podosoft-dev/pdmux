import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** The host settings tools asked of the running API, and what the REST routes then say. */

let api: LiveApi;
let admin: Who;
let key: string;
let hostId: string;

async function ok(method: string, path: string, body?: unknown): Promise<unknown> {
  const answer = await api.ask(admin, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}

/** Calls an MCP tool with the admin key; the text it answers. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ failed: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!result) throw new Error(`MCP answered ${response.status} ${body.slice(0, 300)}`);
  return { failed: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
}

const audits = async (): Promise<Array<{ action: string; targetId?: string; metadata?: Record<string, unknown> }>> =>
  await ok("GET", "/audit-logs?limit=100") as Array<{ action: string; targetId?: string; metadata?: Record<string, unknown> }>;

beforeAll(async () => {
  api = await startLiveApi();
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok("PUT", "/fleet/settings", { mcpUserTokens: true });
  key = String((await ok("POST", "/account/api-keys", { name: "admin key", tier: "admin", scopes: [] }) as { key: string }).key);
  hostId = String((await ok("POST", "/hosts", { label: "build-01" }) as { id: string }).id);
}, 60_000);

afterAll(async () => {
  await api?.stop();
});

describe("MCP host settings on a running server", () => {
  it("[TC-PDMCP-402] makes a service and a repository folder that the REST routes list", async () => {
    expect((await tool("host_service_create", { hostId, label: "Admin", port: 4173 })).failed).toBe(false);
    expect((await tool("host_git_root_add", { hostId, path: "/srv/work" })).failed).toBe(false);

    expect(await ok("GET", `/hosts/${hostId}/services`)).toMatchObject([{ label: "Admin", port: 4173 }]);
    expect(await ok("GET", `/hosts/${hostId}/git-roots`)).toMatchObject([{ path: "/srv/work" }]);
    expect((await audits()).map((row) => row.action)).toEqual(expect.arrayContaining(["mcp.tool.host_service_create", "mcp.tool.host_git_root_add"]));
  });

  it("[TC-PDMCP-372] keeps the REST collect route's answer and audit, and gives the tool the same", async () => {
    const offline = await api.ask(admin, "POST", `/hosts/${hostId}/collect`, { what: "heartbeat" });
    expect([offline.status, offline.code]).toEqual([409, "HOST_OFFLINE"]);
    expect((await api.ask(admin, "POST", `/hosts/${hostId}/collect`, { what: "all" })).code).toBe("VALIDATION_ERROR");

    const { token } = await ok("POST", `/hosts/${hostId}/tokens`, { name: "test" }) as { token: string };
    const agent = await api.connectAgent(token);
    try {
      expect(await ok("POST", `/hosts/${hostId}/collect`, { what: "repos" })).toEqual({ hostId, what: "repos", ackFrames: 0 });
      expect(JSON.parse((await tool("host_collect", { hostId, what: "repos" })).text)).toEqual({ hostId, what: "repos", ackFrames: 0 });
    } finally {
      agent.close();
    }
    const collected = (await audits()).filter((row) => row.action === "agent.collect");
    expect(collected).toMatchObject([{ metadata: { what: "repos" } }]);
  });
});
