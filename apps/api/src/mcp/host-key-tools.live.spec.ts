import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { CLOUDFLARE_CHOICE } from "../integrations/cloudflare-answers.fixture";
import { startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { liveOrganizations, type LiveOrganizations } from "../testing/live-organizations";

/** The host token, MCP key and Cloudflare tools asked of the running API, beside what the REST routes say. */

const CLOUDFLARE = "cloudflare-token-of-the-live-test";
const NOWHERE = "00000000-0000-4000-8000-000000000000";

let api: LiveApi;
let doors: LiveOrganizations;
let admin: Who;
let adminKey: string;
let writeKey: string;
let readKey: string;
let otherKey: string;
let memberKey: string;
let hostId: string;
let orgHostId: string;

const ok = (who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => doors.ok(who, method, path, body);

async function newKey(who: Who, tier: string): Promise<string> {
  return String((await ok(who, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] })).key);
}

async function rpc(key: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result?: Record<string, unknown> };
  if (!result) throw new Error(`MCP answered ${response.status} ${body.slice(0, 300)}`);
  return result;
}

async function tool(name: string, args: Record<string, unknown>, key = adminKey): Promise<{ failed: boolean; text: string }> {
  const result = (await rpc(key, "tools/call", { name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { failed: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
}

const offered = async (key: string): Promise<string[]> => ((await rpc(key, "tools/list", {})) as { tools: { name: string }[] }).tools.map(({ name }) => name);

const audits = async (): Promise<Array<{ action: string; targetId?: string; metadata?: Record<string, unknown> }>> =>
  (await ok(admin, "GET", "/audit-logs?limit=100")) as unknown as Array<{ action: string; targetId?: string; metadata?: Record<string, unknown> }>;

beforeAll(async () => {
  api = await startLiveApi({ LIVE_CLOUDFLARE_TOKEN: CLOUDFLARE });
  doors = await liveOrganizations(api);
  admin = doors.owner;
  await ok(admin, "PUT", "/fleet/settings", { mcpUserTokens: true });
  [adminKey, writeKey, readKey] = [await newKey(admin, "admin"), await newKey(admin, "write"), await newKey(admin, "read")];
  hostId = String((await ok(admin, "POST", "/hosts", { label: "build-01" })).id);

  const org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "elsewhere", slug: "elsewhere" })).id);
  await doors.open(admin, org);
  await ok(admin, "PUT", "/fleet/settings", { mcpUserTokens: true });
  otherKey = await newKey(admin, "admin");
  orgHostId = String((await ok(admin, "POST", "/hosts", { label: "team-01" })).id);
  const member = await doors.member(org);
  await doors.open(member.who, org);
  memberKey = await newKey(member.who, "write");
  await doors.open(admin, null);
}, 60_000);

afterAll(async () => {
  await api?.stop();
});

describe("MCP host tokens and keys on a running server", () => {
  it("[TC-PDMCP-570] lists a host's tokens and MCP keys without any secret", async () => {
    const { token } = await ok(admin, "POST", `/hosts/${hostId}/tokens`, { name: "installed" });
    const made = await ok(admin, "POST", `/hosts/${hostId}/mcp-keys`, { label: "laptop cli", expiresInDays: 30, scopes: ["read"] });

    for (const key of [adminKey, readKey]) {
      const tokens = await tool("host_tokens_list", { hostId }, key);
      const keys = await tool("host_mcp_keys_list", { hostId }, key);
      expect(tokens.failed).toBe(false);
      expect(JSON.parse(tokens.text)).toMatchObject([{ name: "installed", revokedAt: null }]);
      expect(JSON.parse(keys.text)).toMatchObject([{ label: "laptop cli", scopes: ["read"] }]);
      for (const answer of [tokens.text, keys.text]) {
        expect(answer).not.toContain(String(token));
        expect(answer).not.toContain(String(made.key));
        expect(answer).not.toContain(String(made.keyPrefix));
        expect(answer).not.toMatch(/hash|keyPrefix|[0-9a-f]{64}/i);
      }
    }
  });

  it("[TC-PDMCP-571] says what a token revocation cuts, then revokes as the screen does", async () => {
    const { token, id } = await ok(admin, "POST", `/hosts/${hostId}/tokens`, { name: "in use" });
    const spare = await ok(admin, "POST", `/hosts/${hostId}/tokens`, { name: "spare" });

    const offline = await tool("host_token_revoke", { hostId, tokenId: id });
    expect(offline.text).toContain("refused the next time it connects");

    const agent = await api.connectAgent(String(token));
    try {
      const plan = await tool("host_token_revoke", { hostId, tokenId: id });
      expect(plan.failed).toBe(false);
      expect(JSON.parse(plan.text)).toMatchObject({ pdmux: "dry-run", reversible: false, retryWith: { hostId, tokenId: id, confirm: true } });
      expect(plan.text).toContain("connected NOW with this token");
      expect((await tool("host_token_revoke", { hostId, tokenId: spare.id })).text).toContain("connected now with another token");
      expect(await ok(admin, "GET", `/hosts/${hostId}`)).toMatchObject({ online: true });

      const done = await tool("host_token_revoke", { hostId, tokenId: id, confirm: true });
      expect(done.failed).toBe(false);
      expect(done.text).not.toContain(String(token));
      // The server hung up: it no longer holds a connection for this host.
      expect((await tool("host_token_revoke", { hostId, tokenId: spare.id })).text).toContain("refused the next time it connects");
    } finally {
      agent.close();
    }
    const rows = (await ok(admin, "GET", `/hosts/${hostId}/tokens`)) as unknown as Array<{ id: string; revokedAt: string | null }>;
    expect(rows.find((row) => row.id === id)?.revokedAt).not.toBeNull();
    expect(rows.find((row) => row.id === spare.id)?.revokedAt).toBeNull();
    const mine = (await audits()).filter((row) => row.action === "mcp.tool.host_token_revoke" && row.targetId === id);
    expect(mine.map((row) => row.metadata?.confirmed).sort()).toEqual([false, false, true]);
    expect(JSON.stringify(mine)).not.toContain(String(token));
  });

  it("[TC-PDMCP-571] revokes a host MCP key only when confirmed, and the key stops working", async () => {
    const made = await ok(admin, "POST", `/hosts/${hostId}/mcp-keys`, { label: "to go", expiresInDays: 30, scopes: ["read"] });
    const works = async (): Promise<number> => (await fetch(`http://127.0.0.1:${api.port}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })).status;

    const plan = await tool("host_mcp_key_revoke", { hostId, keyId: made.id });
    expect(JSON.parse(plan.text)).toMatchObject({ pdmux: "dry-run", retryWith: { keyId: made.id, confirm: true } });
    expect(await works()).toBe(200);

    const done = await tool("host_mcp_key_revoke", { hostId, keyId: made.id, confirm: true });
    expect(done.failed).toBe(false);
    expect(done.text).not.toContain(String(made.keyPrefix));
    expect(await works()).toBe(401);
    const mine = (await audits()).filter((row) => row.action === "mcp.tool.host_mcp_key_revoke");
    expect(mine.map((row) => row.metadata?.confirmed).sort()).toEqual([false, true]);
    expect(JSON.stringify(mine)).not.toContain(String(made.keyPrefix));
  });

  it("[TC-PDMCP-572] refuses a lower tier, another organization, a member and an unknown id as REST does", async () => {
    const { id } = await ok(admin, "POST", `/hosts/${hostId}/tokens`, { name: "kept" });

    for (const key of [readKey, writeKey]) {
      const names = await offered(key);
      expect(names).toContain("host_tokens_list");
      expect(names).not.toContain("host_token_revoke");
      expect(names).not.toContain("host_mcp_key_revoke");
      expect((await tool("host_token_revoke", { hostId, tokenId: id, confirm: true }, key)).failed).toBe(true);
    }
    for (const args of [{ hostId }, { hostId, tokenId: id, confirm: true }, { hostId, tokenId: id }]) {
      const name = "tokenId" in args ? "host_token_revoke" : "host_tokens_list";
      const elsewhere = await tool(name, args, otherKey);
      expect([elsewhere.failed, elsewhere.text]).toEqual([true, expect.stringContaining("HOST_NOT_FOUND")]);
    }
    expect((await tool("host_mcp_keys_list", { hostId }, otherKey)).text).toContain("HOST_NOT_FOUND");
    expect((await tool("host_tokens_list", { hostId: NOWHERE })).text).toContain("HOST_NOT_FOUND");
    expect((await tool("host_token_revoke", { hostId, tokenId: NOWHERE, confirm: true })).text).toContain("AGENT_TOKEN_NOT_FOUND");
    expect((await tool("host_mcp_key_revoke", { hostId, keyId: NOWHERE, confirm: true })).text).toContain("MCP_KEY_NOT_FOUND");
    for (const name of ["host_tokens_list", "host_mcp_keys_list"]) {
      const refused = await tool(name, { hostId: orgHostId }, memberKey);
      expect([refused.failed, refused.text]).toEqual([true, expect.stringContaining("FLEET_ADMIN_REQUIRED")]);
    }
    const rows = (await ok(admin, "GET", `/hosts/${hostId}/tokens`)) as unknown as Array<{ id: string; revokedAt: string | null }>;
    expect(rows.find((row) => row.id === id)?.revokedAt).toBeNull();
  });
});

describe("MCP connection tools on a running server", () => {
  it("[TC-PDMCP-575] reads the Cloudflare connection and disconnects only when confirmed", async () => {
    expect(JSON.parse((await tool("cloudflare_get", {})).text)).toEqual({ connected: false });
    expect((await tool("cloudflare_disconnect", { confirm: true })).text).toContain("CLOUDFLARE_NOT_CONNECTED");
    await ok(admin, "PUT", "/integrations/cloudflare", { apiToken: CLOUDFLARE, ...CLOUDFLARE_CHOICE });

    for (const key of [adminKey, readKey]) {
      const read = await tool("cloudflare_get", {}, key);
      expect(JSON.parse(read.text)).toMatchObject({ baseDomain: "apps.example.com", accessPolicyName: "Team members", tokenConfigured: true });
      expect(read.text).not.toContain(CLOUDFLARE);
    }
    expect(JSON.parse((await tool("cloudflare_get", {}, otherKey)).text)).toEqual({ connected: false });
    expect(await offered(writeKey)).not.toContain("cloudflare_disconnect");
    expect((await tool("cloudflare_disconnect", { confirm: true }, writeKey)).failed).toBe(true);
    expect((await tool("cloudflare_disconnect", { confirm: true }, otherKey)).text).toContain("CLOUDFLARE_NOT_CONNECTED");

    const plan = await tool("cloudflare_disconnect", {});
    expect(JSON.parse(plan.text)).toMatchObject({ pdmux: "dry-run", reversible: false, retryWith: { confirm: true } });
    expect(await ok(admin, "GET", "/integrations/cloudflare")).toMatchObject({ connected: true });

    expect((await tool("cloudflare_disconnect", { confirm: true })).failed).toBe(false);
    expect(JSON.parse((await tool("cloudflare_get", {})).text)).toEqual({ connected: false });
    const mine = (await audits()).filter((row) => row.action === "mcp.tool.cloudflare_disconnect");
    expect(mine.map((row) => row.metadata?.confirmed).sort()).toEqual([false, true]);
    expect(JSON.stringify(mine)).not.toContain(CLOUDFLARE);
  });

  it("[TC-PDMCP-573] serves the VM provider tools, to an admin key only", async () => {
    for (const name of ["vm_provider_delete", "vm_provider_test"]) {
      expect((await tool(name, { providerId: NOWHERE })).text).toContain("VM_PROVIDER_NOT_FOUND");
      expect(await offered(writeKey)).not.toContain(name);
    }
    expect((await tool("vm_provider_update", { providerId: NOWHERE, name: "x" })).text).toContain("VM_PROVIDER_NOT_FOUND");
  });
});
