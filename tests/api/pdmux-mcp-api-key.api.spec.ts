import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";

/**
 * A personal API key made on the account page (PodoKit, `pdk_…`) is an MCP credential: the
 * same tools, tiers and per-fleet switch as a `pdmux_usr_` token, and the `workflow:approve`
 * scope is what lets it answer approvals.
 *
 * ⚠ EXCLUSIVE: it turns the organization's `mcpUserTokens` fleet setting on and off, and puts
 * it back. The keys it makes are its own and are revoked at the end.
 */

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:5001";

interface CreatedKey { id: string; key: string; tier: string; scopes: string[] }
interface Whoami { tier: string; canApprove: boolean }

async function createKey(account: APIRequestContext, data: { name: string; tier: string; scopes?: string[] }): Promise<CreatedKey> {
  const response = await account.post("/api/account/api-keys", { data: { ...data, expiresInDays: 1 } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as CreatedKey;
}

async function setFleetTokens(account: APIRequestContext, on: boolean): Promise<void> {
  const response = await account.put("/api/fleet/settings", { data: { mcpUserTokens: on } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "pdmux-api-key-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  }));
  return client;
}

async function text<T>(client: Client, name: string): Promise<T> {
  const result = await client.callTool({ name, arguments: {} });
  expect(result.isError, `${name} failed: ${JSON.stringify(result.content)}`).not.toBe(true);
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as T;
}

/** A bare MCP request with only the key: no cookie, no origin. */
async function statusWith(key: string): Promise<number> {
  const response = await fetch(new URL("/mcp", baseURL), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.body?.cancel();
  return response.status;
}

test("[TC-PDMCP-084] [TC-PDMCP-082] [TC-PDMCP-083] a key from the account page drives /mcp at its tier, and approves only with the scope", { tag: "@exclusive" }, async ({ playwright, e2eState }) => {
  const account = await playwright.request.newContext({ baseURL, storageState: e2eState, extraHTTPHeaders: { origin: baseURL } });
  const capabilities = (await (await account.get("/api/account/capabilities")).json()) as { apiKey?: boolean };
  test.skip(!capabilities.apiKey, "personal API keys are turned off on this server");

  // pdmux registers the scope; the account page offers it.
  expect(await (await account.get("/api/account/api-key-scopes")).json())
    .toContainEqual({ id: "workflow:approve", labelKey: "workflows.scopes.approve", adminOnly: false });

  const before = (await (await account.get("/api/fleet/settings")).json()) as { mcpUserTokens: boolean };
  const made: string[] = [];
  try {
    await setFleetTokens(account, true);
    const stamp = Date.now();
    const approver = await createKey(account, { name: `mcp-approve-${stamp}`, tier: "write", scopes: ["workflow:approve"] });
    const plain = await createKey(account, { name: `mcp-plain-${stamp}`, tier: "write" });
    made.push(approver.id, plain.id);
    expect(approver.key.startsWith("pdk_")).toBe(true);

    const approving = await connect(approver.key);
    try {
      expect(await text<Whoami>(approving, "pdmux_whoami")).toMatchObject({ tier: "operate", canApprove: true });
      expect(Array.isArray(await text<unknown[]>(approving, "hosts_list"))).toBe(true);
    } finally {
      await approving.close();
    }

    const unscoped = await connect(plain.key);
    try {
      expect(await text<Whoami>(unscoped, "pdmux_whoami")).toMatchObject({ tier: "operate", canApprove: false });
      const refused = await unscoped.callTool({ name: "workflow_approval_decide", arguments: { stepId: "s-1", option: "ship" } });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("APPROVAL_KEY_NOT_ALLOWED");
    } finally {
      await unscoped.close();
    }

    // The fleet's switch for account credentials covers keys too.
    await setFleetTokens(account, false);
    expect(await statusWith(approver.key)).toBe(403);
    await setFleetTokens(account, true);

    // A revoked key is any unknown string.
    expect((await account.delete(`/api/account/api-keys/${approver.id}`)).status()).toBe(204);
    made.shift();
    expect(await statusWith(approver.key)).toBe(401);
  } finally {
    await setFleetTokens(account, before.mcpUserTokens);
    for (const id of made) await account.delete(`/api/account/api-keys/${id}`);
    await account.dispose();
  }
});
