import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { LocalJobQueue } from "../jobs-local/local-job.queue";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, until as eventually, type Answer, type LiveApi, type Who } from "../testing/live-api";
import { KEY_PERMISSIONS_SWEEP_JOB, OPEN_KEY_PERMISSIONS } from "./key-permissions.service";

/** Extra permissions of API keys, asked of the running API: who gives one, and what a key with all of them still cannot do. */

const NOWHERE = "00000000-0000-4000-8000-000000000000";
const AT = "/account/api-key-permissions";
const SECRET = "provider-secret-nobody-reads-back";
type Tier = "read" | "write" | "admin";
interface Key { id: string; who: Who; text: string; name: string }
interface Held { id: string; name: string; expiresAt: string }

let api: LiveApi;
let owner: Who;
/** A second server administrator, whose role can be taken away and given back. */
let boss: { id: string; who: Who };
let plain: { id: string; who: Who };

const said = ({ status, code }: Answer): string => `${status}${code ? ` ${code}` : ""}`;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${said(answer)}`);
  return answer.body;
}
async function makeKey(who: Who, tier: Tier, scopes: string[] = []): Promise<Key> {
  const name = `${tier} ${crypto.randomUUID().slice(0, 8)}`;
  const made = await ok(who, "POST", "/account/api-keys", { name, tier, scopes });
  return { id: String(made.id), who: { "x-api-key": String(made.key) }, text: String(made.key), name };
}
async function give(who: Who, key: Key, permissions: readonly string[] = ["runs:override"], days: unknown = 7): Promise<Held[]> {
  return (await ok(who, "POST", AT, { keyId: key.id, permissions, days })).permissions as Held[];
}
const setRole = (userId: string, role: string): Promise<unknown> => ok(owner, "POST", "/api/auth/admin/set-role", { userId, role });

/** The permissions the server says this key has now, over MCP: each call asks the shared check anew. */
async function whoami(key: Key): Promise<Held[] | null> {
  const client = new Client({ name: "live", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${api.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key.text}` } } }));
  try {
    const { content } = (await client.callTool({ name: "pdmux_whoami", arguments: {} })) as { content: { text: string }[] };
    return (JSON.parse(content[0]?.text ?? "{}") as { extraPermissions: Held[] | null }).extraPermissions;
  } finally { await client.close(); }
}
const names = async (key: Key): Promise<string[] | undefined> => (await whoami(key))?.map(({ name }) => name).sort();

async function cookiesOf(path: string, who: Who, body: unknown): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, {
    method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...who }, body: JSON.stringify(body),
  });
  if (response.status !== 200) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  // As a browser keeps them: the last one of a name counts, and an empty one is gone.
  const kept = new Map(response.headers.getSetCookie().map((line) => { const [pair = ""] = line.split(";"); return [pair.slice(0, pair.indexOf("=")), pair] as const; }));
  return [...kept].filter(([name, pair]) => pair !== `${name}=`).map(([, pair]) => pair).join("; ");
}

function rows<T>(sql: string, ...values: string[]): T[] {
  const db = new Database(api.databaseFile, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return db.query(sql).all(...values) as T[];
  } finally { db.close(); }
}

/** What only a signed-in person does, by the permission that will open it, and how it refuses a key today. */
const PERSON = "403 CREDENTIAL_PERSON_REQUIRED";
const CLI = "403 AI_CLI_PERSON_REQUIRED";
const RUN = "403 APPROVAL_NEEDS_PERSON";
const TALK = "403 API_KEY_FORBIDDEN(surface)";
const NODE = "403 NODE_RUN_NEEDS_PERSON";
const CLOSED: [string, string, string, unknown?][] = [
  ["GET", "/host-credentials", PERSON], ["POST", "/host-credentials", PERSON, {}], ["PUT", `/host-credentials/${NOWHERE}`, PERSON, {}],
  ["DELETE", `/host-credentials/${NOWHERE}`, PERSON], ["POST", "/host-credentials/preview", PERSON, {}], ["POST", `/host-credentials/${NOWHERE}/apply`, PERSON, {}],
  ["GET", `/hosts/${NOWHERE}/credentials`, PERSON],
  ["POST", `/hosts/${NOWHERE}/sign-ins`, PERSON, {}], ["GET", `/hosts/${NOWHERE}/sign-ins/${NOWHERE}`, PERSON], ["DELETE", `/hosts/${NOWHERE}/sign-ins/${NOWHERE}`, PERSON],
  ["POST", "/ai-cli-installs/preview", CLI, {}], ["PUT", "/ai-cli-installs/claude", CLI, {}], ["DELETE", "/ai-cli-installs/claude", CLI], ["POST", "/ai-cli-installs/claude/apply", CLI, {}],
  ["POST", `/workflows/runs/${NOWHERE}/start-now`, RUN, { revision: 1 }],
  ["POST", `/workflows/runs/${NOWHERE}/leases/${NOWHERE}/acknowledge`, RUN, { seen: "2026-12-24T00:00:00.000Z" }],
  ["GET", "/conversations", TALK], ["POST", "/conversations", TALK, {}], ["GET", `/conversations/${NOWHERE}`, TALK], ["POST", `/conversations/${NOWHERE}/disconnect`, TALK],
  ["PUT", "/conversations/retention", TALK, { days: 30 }], ["POST", `/conversations/${NOWHERE}/send`, TALK, {}], ["POST", `/conversations/${NOWHERE}/answer`, TALK, {}], ["POST", "/conversations/start", TALK, {}],
];
const SHARES: [string, string, unknown?][] = [
  ["GET", "/shares?teamId=x"], ["GET", "/shares/mine"], ["GET", "/shares/resources"], ["GET", "/shares/sessions"],
  ["POST", "/shares", {}], ["PATCH", `/shares/${NOWHERE}`, {}], ["DELETE", `/shares/${NOWHERE}`],
];

/** The refusal of a key, not that the share is not there. */
const SHARE_REFUSAL = /: 404 TEAM_SHARING_DISABLED$/;
const ONE_STEP = {
  schema: WORKFLOW_SCHEMA, name: "One step", inputs: [], edges: [{ id: "e1", from: "start", to: "act", when: "success" }],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "act", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 0 } }],
};

beforeAll(async () => {
  api = await startLiveApi();
  owner = (await api.signIn(LIVE_ADMIN)).who;
  boss = await api.signIn("boss@example.com");
  plain = await api.signIn("plain@example.com");
  await setRole(boss.id, "admin");
  await ok(owner, "PUT", "/account/settings", { workflowsEnabled: true, teams: true, teamSharing: true });
  for (const who of [owner, boss.who]) await ok(who, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("giving an API key an extra permission", () => {
  it("[TC-PDMCP-185] a key has none until it is given one, and the 32 addresses that refuse every key do so, but those that an open permission opens once it has that", async () => {
    const key = await makeKey(owner, "admin");
    expect(await whoami(key)).toEqual([]);
    const listed = (await ok(owner, "GET", AT)) as { mayGive: boolean; keys: { id: string; permissions: unknown[] }[] };
    expect([listed.mayGive, listed.keys.find(({ id }) => id === key.id)?.permissions]).toEqual([true, []]);
    const answers = async (): Promise<string[]> => {
      const all: string[] = [];
      for (const [method, path, , body] of CLOSED) all.push(`${method} ${path}: ${said(await api.ask(key.who, method, path, body))}`);
      for (const [method, path, body] of SHARES) all.push(`${method} ${path}: ${said(await api.ask(key.who, method, path, body))}`);
      return all;
    };
    const { id: workflowId } = await ok(owner, "POST", "/workflows", { definition: ONE_STEP });
    const nodeRun = async (): Promise<string> => said(await api.ask(key.who, "POST", `/workflows/${String(workflowId)}/node-runs`, { nodeId: "act" }));
    expect(await nodeRun()).toBe(NODE);
    const before = await answers();
    expect(before.slice(0, CLOSED.length)).toEqual(CLOSED.map(([method, path, refusal]) => `${method} ${path}: ${refusal}`));
    for (const line of before.slice(CLOSED.length)) expect(line).toMatch(SHARE_REFUSAL);
    await give(owner, key, OPEN_KEY_PERMISSIONS);
    expect(await names(key)).toEqual([...OPEN_KEY_PERMISSIONS].sort());
    // Let past the refusal of a key, each says what is wrong with the request itself.
    const next = (line: string): string => (line.includes("host-credentials") || line.endsWith(`/hosts/${NOWHERE}/credentials: ${PERSON}`) ? line.replace(PERSON, credential(line)) : line.includes("/sign-ins") ? line.replace(PERSON, "404 HOST_NOT_FOUND") : line).replace(RUN, "404 RUN_NOT_FOUND")
      .replace(CLI, /DELETE|apply/.test(line) ? "404 AI_CLI_NOT_SET" : "400 VALIDATION_ERROR")
      .replace(TALK, /^GET \/conversations:|retention/.test(line) ? "200" : /\/conversations\/0/.test(line) && !/send|answer/.test(line) ? "404 CONVERSATION_NOT_FOUND" : "400 VALIDATION_ERROR");
    // Making a credential takes a value, which no key gives.
    const credential = (line: string): string => line.startsWith("POST /host-credentials:") ? "403 CREDENTIAL_VALUE_PERSON_REQUIRED"
      : line.startsWith("GET /host-credentials:") ? "200" : line.startsWith("GET /hosts/") ? "404 HOST_NOT_FOUND"
        : /^DELETE|apply/.test(line) ? "404 CREDENTIAL_NOT_FOUND" : "400 VALIDATION_ERROR";
    // With teams:share, every share address but the one that lists what others shared with the person.
    const shared = (line: string): string => line.startsWith("GET /shares/sessions:") ? line : line
      .replace(/(\/shares\?teamId=x: ).*/, "$1404 TEAM_NOT_FOUND").replace(/(\/shares\/(mine|resources): ).*/, "$1200")
      .replace(/^((POST|PATCH) \/shares\b.*?: ).*/, "$1400 VALIDATION_ERROR").replace(/^(DELETE \/shares\/.*?: ).*/, "$1404 SHARE_NOT_FOUND");
    expect(await answers()).toEqual(before.map(next).map(shared));
    // Let past it too, this one is told that a delay cannot be run by itself.
    expect(await nodeRun()).toBe("400 VALIDATION_ERROR");
  });

  it("[TC-PDMCP-186] only a server administrator signed in as themselves gives one, and to their own key", async () => {
    const mine = await makeKey(boss.who, "admin");
    const theirs = await makeKey(owner, "admin");
    const plainKey = await makeKey(plain.who, "write");
    const ask = async (who: Who, key: Key): Promise<string> => said(await api.ask(who, "POST", AT, { keyId: key.id, permissions: ["runs:override"], days: 1 }));

    expect(await ask(plain.who, plainKey)).toBe("403 ADMIN_REQUIRED");
    expect(await ask({}, mine)).toBe("401 AUTH_REQUIRED");
    expect(await ask(boss.who, theirs)).toBe("404 API_KEY_NOT_FOUND");
    for (const method of ["GET", "POST"]) expect(said(await api.ask(mine.who, method, AT, method === "POST" ? { keyId: mine.id, permissions: ["runs:override"], days: 1 } : undefined))).toBe("403 API_KEY_FORBIDDEN(account-management)");

    const verifier = "v".repeat(64);
    const state = "s".repeat(43);
    const { code } = await ok(boss.who, "POST", "/api/auth/mobile/authorize", { client_id: "pdmux-ios", state, code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    const phone = { cookie: await cookiesOf("/mobile/token", {}, { client_id: "pdmux-ios", state, code, code_verifier: verifier }) };
    expect(await ask(phone, mine)).toBe("403 KEY_PERMISSION_PERSON_REQUIRED");
    expect((await ok(phone, "GET", AT)).mayGive).toBe(false);

    // Somebody opened as another person, who is an administrator by the time it is asked: the role alone would let it through.
    const other = await api.signIn("other@example.com");
    const otherKey = await makeKey(other.who, "write");
    const opened = { cookie: await cookiesOf("/admin/impersonate-user", owner, { userId: other.id }) };
    // Written to the file: the route that sets a role also ends the person's sessions.
    const db = new Database(api.databaseFile);
    db.run("PRAGMA busy_timeout = 5000");
    db.query("UPDATE user SET role = 'admin' WHERE id = ?").run(other.id);
    db.close();
    expect(await ask(opened, otherKey)).toBe("403 KEY_PERMISSION_PERSON_REQUIRED");
    expect((await ok(opened, "GET", AT)).mayGive).toBe(false);

    expect(rows("SELECT * FROM api_key_permissions WHERE keyId IN (?, ?, ?)", mine.id, plainKey.id, otherKey.id)).toEqual([]);
    expect(await ask(boss.who, mine)).toBe("201");
    // A key whose tier the group needs more than is told so, not given something that opens nothing.
    const low = await makeKey(boss.who, "read");
    expect(await ask(boss.who, low)).toBe("409 KEY_PERMISSION_TIER_TOO_LOW");
    expect(await whoami(low)).toEqual([]);
  });

  it("[TC-PDMCP-205] what is not open yet is not listed, and giving it is refused, alone or with one that is", async () => {
    const key = await makeKey(owner, "admin");
    expect((await ok(owner, "GET", AT)).permissions).toEqual([{ name: "hosts:credentials", tier: "admin" }, { name: "hosts:ai-sign-in", tier: "admin" }, { name: "hosts:ai-cli", tier: "admin" }, { name: "runs:override", tier: "write" }, { name: "conversations:use", tier: "write" }, { name: "teams:share", tier: "write" }, { name: "users:approve", tier: "admin" }, { name: "teams:manage", tier: "admin" }, { name: "organizations:invite", tier: "admin" }]);
    for (const permissions of [["hosts:everything"], ["runs:override", "hosts:everything"]]) {
      expect([permissions, said(await api.ask(owner, "POST", AT, { keyId: key.id, permissions, days: 7 }))]).toEqual([permissions, "400 VALIDATION_ERROR"]);
    }
    expect(rows("SELECT * FROM api_key_permissions WHERE keyId = ?", key.id)).toEqual([]);
  });

  it("[TC-PDMCP-206] of several who take one back at once, one is told it did, and one row says so", async () => {
    const key = await makeKey(owner, "write");
    const [held] = await give(owner, key);
    const answers = await Promise.all(Array.from({ length: 6 }, () => api.ask(owner, "DELETE", `${AT}/${held?.id ?? ""}`)));
    expect(answers.map(said).sort()).toEqual(["200", ...Array<string>(5).fill("404 KEY_PERMISSION_NOT_FOUND")]);
    expect(rows("SELECT id FROM audit_logs WHERE action = 'key.permission.revoke' AND \"targetId\" = ?", key.id)).toHaveLength(1);
  });

  it("[TC-PDMCP-187] never without an end, nor for longer than 90 days", async () => {
    const key = await makeKey(owner, "admin");
    for (const days of [undefined, null, 0, 2, 91, 365, "7", 1.5]) {
      expect([days, (await api.ask(owner, "POST", AT, { keyId: key.id, permissions: ["runs:override"], days })).status]).toEqual([days, 400]);
    }
    for (const permissions of [[], ["everything"], "runs:override"]) expect((await api.ask(owner, "POST", AT, { keyId: key.id, permissions, days: 7 })).status).toBe(400);
    expect(await whoami(key)).toEqual([]);
    const [given] = await give(owner, key, ["runs:override"], 90);
    expect(Date.parse(given?.expiresAt ?? "") - Date.now()).toBeLessThanOrEqual(90 * 86_400_000);
  });

  it("[TC-PDMCP-188] it stops with its giver's role, comes back with it, and [TC-PDMCP-189] ends when it is taken back", async () => {
    const key = await makeKey(boss.who, "admin");
    const given = await give(boss.who, key);
    expect(await names(key)).toEqual(["runs:override"]);
    await setRole(boss.id, "user");
    expect(await whoami(key)).toEqual([]);
    // Demoted, they give nothing more, and may still take back.
    expect(said(await api.ask(boss.who, "POST", AT, { keyId: key.id, permissions: ["runs:override"], days: 1 }))).toBe("403 ADMIN_REQUIRED");
    await setRole(boss.id, "admin");
    expect((await whoami(key))?.map(({ name, expiresAt }) => [name, expiresAt])).toEqual(given.map(({ name, expiresAt }) => [name, expiresAt]));
    const id = given[0]?.id ?? "";
    expect(said(await api.ask(owner, "DELETE", `${AT}/${id}`))).toBe("404 KEY_PERMISSION_NOT_FOUND");
    expect(said(await api.ask(key.who, "DELETE", `${AT}/${id}`))).toBe("403 API_KEY_FORBIDDEN(account-management)");
    expect(await names(key)).toEqual(["runs:override"]);
    await setRole(boss.id, "user");
    await ok(boss.who, "DELETE", `${AT}/${id}`);
    await setRole(boss.id, "admin");
    expect(await whoami(key)).toEqual([]);
    await give(boss.who, key);
    // With the key gone nothing signs in with it, so nothing of it counts.
    await api.ask(boss.who, "DELETE", `/account/api-keys/${key.id}`);
    expect((await api.ask(key.who, "GET", "/hosts")).status).toBe(401);
    await expect(whoami(key)).rejects.toThrow();
    expect(((await ok(boss.who, "GET", AT)).keys as { id: string }[]).some(({ id }) => id === key.id)).toBe(false);
  });

  it("[TC-PDMCP-190] the server's hourly job deletes what ended long ago, and only that", async () => {
    const key = await makeKey(boss.who, "write");
    await give(boss.who, key);
    const [kept] = await give(boss.who, key);
    const left = (): string[] => rows<{ id: string }>("SELECT id FROM api_key_permissions WHERE \"keyId\" = ?", key.id).map(({ id }) => id);
    expect(left()).toHaveLength(2);
    const sql = new SQL(`sqlite://${api.databaseFile}`);
    try {
      await sql`PRAGMA busy_timeout = 5000`;
      await sql`UPDATE api_key_permissions SET "endedAt" = ${"2020-01-01 00:00:00.000"} WHERE "keyId" = ${key.id} AND "endedAt" IS NOT NULL`;
      // The job its schedule adds every hour, added now; the server's own handler runs it.
      await new LocalJobQueue(sql).enqueue(KEY_PERMISSIONS_SWEEP_JOB, {});
    } finally { await sql.close(); }
    for (let turn = 0; turn < 200 && left().length > 1; turn += 1) await Bun.sleep(25);
    expect(left()).toEqual([kept?.id ?? ""]);
  }, 15_000);

  it("[TC-PDMCP-192] giving and taking back are recorded with who, the key's name and the permission, and never the key", async () => {
    const key = await makeKey(boss.who, "admin");
    const [given] = await give(boss.who, key, ["runs:override"], 30);
    await ok(boss.who, "DELETE", `${AT}/${given?.id ?? ""}`);
    const written = rows<Record<string, unknown>>("SELECT * FROM audit_logs WHERE \"targetId\" = ? ORDER BY \"createdAt\"", key.id);
    expect(written.map(({ action }) => action).sort()).toEqual(["key.permission.give", "key.permission.revoke"]);
    for (const row of written) {
      expect([row.actorId, row.targetLabel]).toEqual([boss.id, key.name]);
      expect(JSON.parse(String(row.metadata))).toEqual({ key: { id: key.id, name: key.name }, permission: { id: given?.id, name: "runs:override" }, expiresAt: given?.expiresAt });
      expect(JSON.stringify(row)).not.toContain(key.text);
    }
  });
});

describe("a key with every extra permission", () => {
  let key: Key;
  let platform: ReturnType<typeof Bun.serve> | null = null;
  afterAll(async () => { await platform?.stop(true); });
  beforeAll(async () => {
    key = await makeKey(owner, "admin", ["workflow:approve"]);
    await give(owner, key, OPEN_KEY_PERMISSIONS);
    expect(await names(key)).toEqual([...OPEN_KEY_PERMISSIONS].sort());
    expect(OPEN_KEY_PERMISSIONS).toContain("hosts:credentials");
  });

  it("[TC-PDMCP-196] makes no key or token, gives and extends no permission, and changes no role or login", async () => {
    const second = await makeKey(owner, "write");
    const [held] = await give(owner, second, ["runs:override"], 1);
    const asks: [string, string, unknown?][] = [
      ["POST", "/account/api-keys", { name: "more", tier: "read", scopes: [] }], ["DELETE", `/account/api-keys/${second.id}`],
      ["POST", "/account/mcp-tokens", { label: "more", expiresInDays: 30, tier: "read" }], ["DELETE", `/account/mcp-tokens/${NOWHERE}`],
      ["GET", AT], ["POST", AT, { keyId: key.id, permissions: ["runs:override"], days: 90 }], ["POST", AT, { keyId: second.id, permissions: ["runs:override"], days: 90 }], ["DELETE", `${AT}/${held?.id ?? ""}`],
      ["POST", "/api/auth/admin/set-role", { userId: plain.id, role: "admin" }], ["POST", "/api/auth/admin/set-user-password", { userId: plain.id, newPassword: "another-Passw0rd!" }],
      ["POST", "/api/auth/admin/impersonate-user", { userId: plain.id }], ["POST", "/api/auth/change-password", { currentPassword: "x", newPassword: "another-Passw0rd!" }],
      ["POST", "/api/auth/api-key/create", { name: "more" }], ["POST", "/api/auth/two-factor/disable", { password: "x" }],
    ];
    // Before and after it handed a credential to a host: that is no way to any of them.
    const refused = async (): Promise<void> => { for (const [method, path, body] of asks) expect([method, path, (await api.ask(key.who, method, path, body)).status]).toEqual([method, path, 403]); };
    await refused();
    await ok(owner, "POST", "/host-credentials", { name: "for-a-key", kind: "env", target: "FOR_A_KEY", value: SECRET, targets: [{ tag: "for-a-key" }] });
    await ok(key.who, "POST", "/hosts", { label: "by a key", tags: ["for-a-key"] });
    await refused();
    expect(rows("SELECT role FROM user WHERE id = ?", plain.id)).toEqual([{ role: "user" }]);
    expect((await whoami(second))?.map(({ expiresAt }) => expiresAt)).toEqual([held?.expiresAt ?? ""]);
  });

  it("[TC-PDMCP-197] does not approve a run it started, and skips no approval", async () => {
    const position = { x: 0, y: 0 };
    const definition = {
      schema: WORKFLOW_SCHEMA, name: "Gate", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position },
        { id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "hold", label: "Hold" }] }, position },
        { id: "act", type: "delay", config: { ms: 1_000 }, position },
      ],
      edges: [{ id: "e1", from: "start", to: "ask", when: "success" }, { id: "e2", from: "ask", to: "act", when: "go" }],
    };
    const { id } = await ok(owner, "POST", "/workflows", { definition });
    await ok(owner, "PATCH", `/workflows/${String(id)}`, { enabled: true });
    type Run = { id: string; revision: number; steps: { id: string; nodeId: string; state: string }[] };
    const waiting = async (who: Who): Promise<{ run: Run; stepId: string }> => {
      const { run } = (await ok(who, "POST", `/workflows/${String(id)}/runs`, { inputs: {} })) as { run: Run };
      for (let turn = 0; turn < 200; turn += 1) {
        const read = (await ok(owner, "GET", `/workflows/runs/${run.id}`)) as unknown as Run & { run?: Run };
        const now = read.run ?? read;
        const step = now.steps.find(({ nodeId }) => nodeId === "ask");
        const approvals = (await ok(owner, "GET", "/workflows/approvals")).approvals as { stepId: string }[];
        if (step && approvals.some(({ stepId }) => stepId === step.id)) return { run: now, stepId: step.id };
        await Bun.sleep(25);
      }
      throw new Error("the approval never waited");
    };
    // It is the key that hands out credentials, and still not the one that approves.
    expect((await api.ask(key.who, "GET", "/host-credentials")).status).toBe(200);
    const own = await waiting(key.who);
    expect(said(await api.ask(key.who, "POST", `/workflows/approvals/${own.stepId}`, { option: "go" }))).toBe("403 APPROVAL_STARTED_BY_THIS_KEY");
    const persons = await waiting(owner);
    for (const { run, stepId } of [own, persons]) {
      expect(said(await api.ask(key.who, "POST", `/workflows/runs/${run.id}/steps/${stepId}/skip`, { revision: run.revision }))).toBe("403 APPROVAL_NEEDS_PERSON");
    }
    // It may answer the one a person started: that right is its scope's, and none of these permissions is what stopped it above.
    expect((await api.ask(key.who, "POST", `/workflows/approvals/${persons.stepId}`, { option: "hold" })).status).toBeLessThan(300);
  }, 30_000);

  it("[TC-PDMCP-198] reads no stored secret and confirms no VM provider", async () => {
    // A provider is reached before it is saved: one of this test's own answers.
    const dir = mkdtempSync(join(tmpdir(), "pdmux-provider-"));
    const [keyFile, certFile] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
    const caCertificate = readFileSync(certFile, "utf8");
    platform = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(keyFile, "utf8"), cert: caCertificate }, fetch: () => Response.json({ data: { version: "8.0" } }) });
    rmSync(dir, { recursive: true, force: true });
    const provider = { kind: "proxmox", baseUrl: `https://127.0.0.1:${platform.port}`, caCertificate, tokenId: "pdmux@pve!vm-provider", tokenSecret: SECRET };
    const made = await ok(key.who, "POST", "/vm/providers", provider);
    expect(made.confirmed).toBe(false);
    const saved = await ok(key.who, "PATCH", `/vm/providers/${String(made.id)}`, { confirms: made.settingsKey });
    expect(saved.confirmed).toBe(false);
    const credential = await ok(owner, "POST", "/host-credentials", { name: "held", kind: "env", target: "HELD", value: SECRET, targets: [{ tag: "held" }] });
    const machine = { providerId: made.id, label: "by a key", tags: ["held"], idempotencyKey: "create-key-1" };
    expect(said(await api.ask(key.who, "POST", "/vm/machines", machine))).toBe("409 VM_PROVIDER_UNCONFIRMED");
    // The same save by the person confirms it, so it was the key that did not.
    expect((await ok(owner, "PATCH", `/vm/providers/${String(made.id)}`, { confirms: saved.settingsKey })).confirmed).toBe(true);

    for (const [method, path] of [["POST", "/host-credentials"], ["PUT", `/host-credentials/${String(credential.id)}`]] as const) {
      expect(said(await api.ask(key.who, method, path, { name: "more", kind: "env", target: "MORE", value: "another-secret-value", targets: [] }))).toBe("403 CREDENTIAL_VALUE_PERSON_REQUIRED");
    }
    await ok(owner, "POST", "/http-connections", { name: "hook", baseUrl: "https://example.com", methods: ["GET"], headers: [{ name: "X-Token", value: SECRET }] });
    const reads: [string, number][] = [
      ["/host-credentials", 200], ["/vm/providers", 200], ["/http-connections", 200],
      ["/integrations/cloudflare", 200], ["/fleet/settings", 200],
    ];
    for (const [path, status] of reads) {
      const answer = await api.ask(key.who, "GET", path);
      expect([path, answer.status, JSON.stringify(answer.body).includes(SECRET)]).toEqual([path, status, false]);
    }
    // What the person may list says that there is one, never what it is.
    expect(JSON.stringify((await ok(owner, "GET", "/host-credentials")))).toContain(String(credential.id));
  });
});

describe("a key with runs:override", () => {
  const GROUPED = { ...ONE_STEP, name: "Release", concurrency: { group: "release", mode: "exclusive", maxRuns: 5 }, nodes: [ONE_STEP.nodes[0], { ...ONE_STEP.nodes[1], config: { ms: 600_000 } }] };
  type Run = { id: string; revision: number; status: string; group: { state: string } | null };
  const read = async (id: string): Promise<Run> => { const body = await ok(owner, "GET", `/workflows/runs/${id}`); return (body.run ?? body) as unknown as Run; };

  /** Calls a tool as a coding CLI does: its answer, or the text of its refusal. */
  async function tool(key: Key, name: string, args: Record<string, unknown>): Promise<Record<string, unknown> | string> {
    const client = new Client({ name: "live", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${api.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key.text}` } } }));
    try {
      const { content, isError } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      const text = content[0]?.text ?? "";
      return isError ? text : (JSON.parse(text) as Record<string, unknown>);
    } finally { await client.close(); }
  }

  it("[TC-PDMCP-208] [TC-PDMCP-209] [TC-PDMCP-210] [TC-PDMCP-212] starts a waiting run at once over REST and MCP, asked to confirm over MCP, refused once it is taken back", async () => {
    const { id } = await ok(owner, "POST", "/workflows", { definition: GROUPED });
    await ok(owner, "PATCH", `/workflows/${String(id)}`, { enabled: true });
    const start = async (): Promise<string> => ((await ok(owner, "POST", `/workflows/${String(id)}/runs`, { inputs: {} })).run as Run).id;
    const until = async (run: string, status: string): Promise<Run> => {
      for (let turn = 0; turn < 200; turn += 1) {
        const now = await read(run);
        // A run is queued a moment before it stands in the group's line.
        if (now.status === status && (status !== "queued" || now.group?.state === "waiting")) return now;
        await Bun.sleep(25);
      }
      throw new Error(`${run} never was ${status}: ${JSON.stringify(await read(run))}`);
    };
    const first = await start();
    await until(first, "running");
    const [one, two, three] = [await start(), await start(), await start()];
    const revisions = Object.fromEntries(await Promise.all([one, two, three].map(async (run) => [run, (await until(run, "queued")).revision] as const)));

    const key = await makeKey(owner, "write");
    const rest = (run: string): Promise<Answer> => api.ask(key.who, "POST", `/workflows/runs/${run}/start-now`, { revision: revisions[run] });
    const refusal = async (): Promise<void> => {
      const answer = await rest(one);
      expect([said(answer), JSON.stringify(answer.body)]).toEqual([RUN, expect.stringContaining('"permission":"runs:override"')]);
      for (const confirm of [true, false]) expect(await tool(key, "workflow_run_start_now", { runId: one, revision: revisions[one], confirm })).toMatch(/^APPROVAL_NEEDS_PERSON: .*missing permission: runs:override/);
    };
    await refusal();

    const [held] = await give(owner, key);
    const plan = await tool(key, "workflow_run_start_now", { runId: two, revision: revisions[two] });
    expect(plan).toMatchObject({ pdmux: "dry-run", confirmed: false, retryWith: { runId: two, revision: revisions[two], confirm: true } });
    expect((await read(two)).status).toBe("queued");
    const byRest = await rest(one);
    expect([said(byRest), (byRest.body.run as Run | undefined)?.status]).toEqual(["200", "running"]);
    const byTool = (await tool(key, "workflow_run_start_now", (plan as { retryWith: Record<string, unknown> }).retryWith)) as { result: Record<string, unknown> };
    expect((byTool.result.run as Run).status).toBe("running");
    const shape = (value: Record<string, unknown>): string[] => [...Object.keys(value), ...Object.keys(value.run as object)].sort();
    expect(shape(byTool.result)).toEqual(shape(byRest.body));

    for (const [run, action, named] of [[one, "workflow.run.group-skip", { apiKey: { id: key.id, name: key.name } }], [two, "mcp.tool.workflow_run_start_now", { keyName: key.name, confirmed: true }]] as const) {
      const read = () => rows<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE action = ? AND \"targetId\" = ?", action, run).map(({ metadata }) => JSON.parse(metadata) as Record<string, unknown>);
      // A tool's row is written after its answer has gone.
      await eventually(() => read().some(({ permission, confirmed }) => permission !== undefined && confirmed !== false));
      const written = read();
      expect(written.find(({ permission }) => permission !== undefined)).toMatchObject({ ...named, permission: { id: held?.id, name: "runs:override" } });
    }
    await ok(owner, "DELETE", `${AT}/${held?.id ?? ""}`);
    expect(said(await rest(three))).toBe(RUN);
    expect((await read(three)).status).toBe("queued");
    // One for all the refusals before it was given, one for those since it was taken back.
    expect(rows("SELECT id FROM audit_logs WHERE action = 'key.permission.refused' AND \"targetId\" = ?", key.id)).toHaveLength(2);
  }, 30_000);
});
