import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { APIRequestContext } from "@playwright/test";
import { userState } from "../helpers/accounts";
import { expect, test } from "../helpers/pdmux-test";

/**
 * A personal API key made on the account page (PodoKit, `pdk_…`) is an MCP credential: the
 * same tools, tiers and per-fleet switch as a `pdmux_usr_` token. The `workflow:approve`
 * scope, which only a server administrator can give, is what lets it answer approvals, and
 * never on a run the same key started.
 *
 * The worker account is a server administrator; `user@example.com` is not.
 *
 * ⚠ EXCLUSIVE: it turns the organization's `mcpUserTokens` fleet setting and the server's
 * `workflowsEnabled` switch on, and puts both back. Its keys and workflow are its own and are
 * removed at the end.
 */

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const SCOPE = "workflow:approve";

interface CreatedKey { id: string; key: string; tier: string; scopes: string[] }
interface Whoami { tier: string; canApprove: boolean }
interface Approval { stepId: string; runId: string }

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship it?", message: "Answered over MCP.", options: [{ id: "ship", label: "Ship" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
    { id: "wait", type: "delay", config: { ms: 1000 }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
  ],
});

async function createKey(account: APIRequestContext, data: { name: string; tier: string; scopes?: string[] }): Promise<CreatedKey> {
  const response = await account.post("/api/account/api-keys", { data: { ...data, expiresInDays: 1 } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as CreatedKey;
}

async function ok(response: { ok(): boolean; text(): Promise<string> }): Promise<void> {
  expect(response.ok(), await response.text()).toBe(true);
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "pdmux-api-key-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", baseURL), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  }));
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: (result.content as Array<{ text: string }>)[0]?.text ?? "" };
}

async function json<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await callText(client, name, args);
  expect(result.isError, `${name} failed: ${result.text}`).toBe(false);
  return JSON.parse(result.text) as T;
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

test("[TC-PDMCP-084] [TC-PDMCP-082] [TC-PDMCP-083] a key from the account page drives /mcp, and only an administrator's approve key decides", { tag: "@exclusive" }, async ({ playwright, e2eState }) => {
  const account = await playwright.request.newContext({ baseURL, storageState: e2eState, extraHTTPHeaders: { origin: baseURL } });
  const member = await playwright.request.newContext({ baseURL, storageState: userState, extraHTTPHeaders: { origin: baseURL } });
  const capabilities = (await (await account.get("/api/account/capabilities")).json()) as { apiKey?: boolean; appFlags?: { workflowsEnabled?: boolean } };
  test.skip(!capabilities.apiKey, "personal API keys are turned off on this server");

  // pdmux registers the scope as an administrator's to give, and PodoKit holds anyone else to it.
  expect(await (await account.get("/api/account/api-key-scopes")).json())
    .toContainEqual({ id: SCOPE, labelKey: "workflows.scopes.approve", adminOnly: true });
  const refused = await member.post("/api/account/api-keys", { data: { name: `mcp-refused-${Date.now()}`, tier: "write", scopes: [SCOPE], expiresInDays: 1 } });
  const refusal = (await refused.json()) as { id?: string; error?: { code: string } };
  // Should the refusal ever regress, the key it made is not left behind.
  if (refusal.id) await member.delete(`/api/account/api-keys/${refusal.id}`);
  expect(refused.status()).toBe(403);
  expect(refusal.error?.code).toBe("ADMIN_REQUIRED");

  const fleetBefore = (await (await account.get("/api/fleet/settings")).json()) as { mcpUserTokens: boolean };
  const workflowsBefore = capabilities.appFlags?.workflowsEnabled ?? false;
  const made: string[] = [];
  let workflowId = "";
  try {
    await ok(await account.put("/api/fleet/settings", { data: { mcpUserTokens: true } }));
    await ok(await account.put("/api/account/settings", { data: { workflowsEnabled: true } }));
    const stamp = Date.now();
    const starter = await createKey(account, { name: `mcp-start-${stamp}`, tier: "write", scopes: [SCOPE] });
    const decider = await createKey(account, { name: `mcp-decide-${stamp}`, tier: "write", scopes: [SCOPE] });
    const plain = await createKey(account, { name: `mcp-plain-${stamp}`, tier: "write" });
    made.push(starter.id, decider.id, plain.id);
    expect(starter.key.startsWith("pdk_")).toBe(true);

    const created = await account.post("/api/workflows", { data: { definition: definition(`mcp-key-approval-${stamp}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;

    const [starting, deciding, unscoped] = await Promise.all([connect(starter.key), connect(decider.key), connect(plain.key)]);
    try {
      expect(await json<Whoami>(deciding, "pdmux_whoami")).toMatchObject({ tier: "operate", canApprove: true });
      expect(await json<Whoami>(unscoped, "pdmux_whoami")).toMatchObject({ tier: "operate", canApprove: false });
      expect(Array.isArray(await json<unknown[]>(deciding, "hosts_list"))).toBe(true);

      // One key starts the run. The API reads `workflowsEnabled` through a 3-second cache, so a
      // start right after the switch was turned on can still be refused for a moment.
      let runId = "";
      await expect.poll(async () => {
        const started = await callText(starting, "workflow_run_start", { workflowId });
        if (started.isError) return started.text;
        runId = (JSON.parse(started.text) as { run: { id: string } }).run.id;
        return "started";
      }, { timeout: 10_000, intervals: [500] }).toBe("started");
      let approval: Approval | undefined;
      await expect.poll(async () => {
        approval = (await json<{ approvals: Approval[] }>(starting, "workflow_approvals_list")).approvals.find((entry) => entry.runId === runId);
        return Boolean(approval);
      }, { timeout: 20_000 }).toBe(true);
      const decide = { stepId: approval!.stepId, option: "ship" };

      // It cannot open its own gate, and a key without the scope cannot open any.
      const own = await callText(starting, "workflow_approval_decide", decide);
      expect(own.isError).toBe(true);
      expect(own.text).toContain("APPROVAL_STARTED_BY_THIS_KEY");
      const notAllowed = await callText(unscoped, "workflow_approval_decide", decide);
      expect(notAllowed.isError).toBe(true);
      expect(notAllowed.text).toContain("APPROVAL_KEY_NOT_ALLOWED");

      // Another administrator's approve key decides, and the run records which key did.
      const decided = await callText(deciding, "workflow_approval_decide", decide);
      expect(decided.isError, decided.text).toBe(false);
      const run = (await (await account.get(`/api/workflows/runs/${runId}`)).json()) as {
        run: { steps: Array<{ nodeId: string; decision?: { option?: string; via?: { kind: string; keyId: string } } }> };
      };
      expect(run.run.steps.find((step) => step.nodeId === "ask")?.decision).toMatchObject({ option: "ship", via: { kind: "mcp", keyId: decider.id } });
    } finally {
      await Promise.all([starting.close(), deciding.close(), unscoped.close()]);
    }

    // The fleet's switch for account credentials covers keys too.
    await ok(await account.put("/api/fleet/settings", { data: { mcpUserTokens: false } }));
    expect(await statusWith(decider.key)).toBe(403);
    await ok(await account.put("/api/fleet/settings", { data: { mcpUserTokens: true } }));

    // A revoked key is any unknown string.
    expect((await account.delete(`/api/account/api-keys/${decider.id}`)).status()).toBe(204);
    made.splice(made.indexOf(decider.id), 1);
    expect(await statusWith(decider.key)).toBe(401);
  } finally {
    if (workflowId) await account.delete(`/api/workflows/${workflowId}`);
    await account.put("/api/account/settings", { data: { workflowsEnabled: workflowsBefore } });
    await account.put("/api/fleet/settings", { data: { mcpUserTokens: fleetBefore.mcpUserTokens } });
    for (const id of made) await account.delete(`/api/account/api-keys/${id}`);
    await Promise.all([account.dispose(), member.dispose()]);
  }
});

/** start → wait → ask (an approval, still ahead while the wait runs) → act on `ship`. */
const gatedLater = (name: string, title = "Ship it?"): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "wait", type: "delay", config: { ms: 60_000 }, position: { x: 0, y: 110 } },
    { id: "ask", type: "approval", config: { title, options: [{ id: "ship", label: "Ship" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 220 } },
    { id: "act", type: "delay", config: { ms: 1000 }, position: { x: 0, y: 330 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "wait", when: "success" },
    { id: "e2", from: "wait", to: "ask", when: "success" },
    { id: "e3", from: "ask", to: "act", when: "ship" },
  ],
});

test("[TC-PDFLOW-730] [TC-PDFLOW-731] over REST an approve key neither edits its run's approval nor saves it away", { tag: "@exclusive" }, async ({ playwright, e2eState }) => {
  const account = await playwright.request.newContext({ baseURL, storageState: e2eState, extraHTTPHeaders: { origin: baseURL } });
  const capabilities = (await (await account.get("/api/account/capabilities")).json()) as { apiKey?: boolean; appFlags?: { workflowsEnabled?: boolean } };
  test.skip(!capabilities.apiKey, "personal API keys are turned off on this server");
  const before = capabilities.appFlags?.workflowsEnabled ?? false;
  let keyId = "";
  let workflowId = "";
  let runId = "";
  try {
    await ok(await account.put("/api/account/settings", { data: { workflowsEnabled: true } }));
    const name = `rest-key-gate-${Date.now()}`;
    const approver = await createKey(account, { name, tier: "write", scopes: [SCOPE] });
    keyId = approver.id;
    const byKey = async (method: string, path: string, data: unknown): Promise<{ status: number; body: { id?: string; run?: { id: string }; error?: { code?: string } } }> => {
      const response = await fetch(new URL(`/api${path}`, baseURL), { method, headers: { "x-api-key": approver.key, "content-type": "application/json" }, body: JSON.stringify(data) });
      return { status: response.status, body: (await response.json()) as { id?: string; run?: { id: string }; error?: { code?: string } } };
    };

    // The key makes a workflow with an approval and starts it: nothing of that is refused.
    const created = await byKey("POST", "/workflows", { definition: gatedLater(name) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    workflowId = created.body.id ?? "";
    await expect.poll(async () => {
      const started = await byKey("POST", `/workflows/${workflowId}/runs`, {});
      runId = started.body.run?.id ?? "";
      return started.status;
    }, { timeout: 10_000, intervals: [500] }).toBe(202);

    // ⚠ THE REVISION IS READ ONCE THE RUN WAITS. Each step's first start moves it, so read while
    // the run was still starting its first steps it was gone by the time the key's edit arrived
    // (409 instead of the refusal). A step is `waiting` only after its start moved the revision,
    // and nothing moves it again until the 60 s wait ends.
    const runNow = async (): Promise<{ revision: number; steps: Array<{ nodeId: string; status: string }> }> =>
      ((await (await account.get(`/api/workflows/runs/${runId}`)).json()) as { run: { revision: number; steps: Array<{ nodeId: string; status: string }> } }).run;
    let revision = -1;
    await expect.poll(async () => {
      const run = await runNow();
      revision = run.revision;
      return run.steps.some((step) => step.nodeId === "wait" && step.status === "waiting");
    }, { timeout: 10_000, intervals: [100] }).toBe(true);
    const reworded = { revision, action: "update", nodeId: "ask", node: { type: "approval", config: { title: "Anything?", options: [{ id: "ship", label: "Ship" }, { id: "hold", label: "Hold" }] } } };
    const edit = await byKey("POST", `/workflows/runs/${runId}/edits`, reworded);
    expect([edit.status, edit.body.error?.code]).toEqual([403, "APPROVAL_NEEDS_PERSON"]);
    const save = await byKey("PUT", `/workflows/${workflowId}`, { definition: gatedLater(name, "Anything?") });
    expect([save.status, save.body.error?.code]).toEqual([403, "APPROVAL_NEEDS_PERSON"]);

    // The same edit by a person signed in goes through, at the revision the key was refused at:
    // neither the waiting run nor the refusals moved it.
    const byPerson = await account.post(`/api/workflows/runs/${runId}/edits`, { data: reworded });
    expect(byPerson.status(), await byPerson.text()).toBe(200);
  } finally {
    if (runId) await account.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await account.delete(`/api/workflows/${workflowId}`);
    if (keyId) await account.delete(`/api/account/api-keys/${keyId}`);
    await account.put("/api/account/settings", { data: { workflowsEnabled: before } });
    await account.dispose();
  }
});
