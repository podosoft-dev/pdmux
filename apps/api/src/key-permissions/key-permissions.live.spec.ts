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
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type Answer, type LiveApi, type Who } from "../testing/live-api";
import { KEY_PERMISSION_NAMES } from "./key-permissions.service";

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
async function give(who: Who, key: Key, permissions: readonly string[] = KEY_PERMISSION_NAMES, days: unknown = 7): Promise<Held[]> {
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
  it("[TC-PDMCP-185] a key has none until it is given one, and what is a person's stays closed with or without them", async () => {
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
    const before = await answers();
    expect(before.slice(0, CLOSED.length)).toEqual(CLOSED.map(([method, path, refusal]) => `${method} ${path}: ${refusal}`));
    for (const line of before.slice(CLOSED.length)) expect(line).toMatch(/: 40[34] /);
    await give(owner, key);
    expect(await names(key)).toEqual([...KEY_PERMISSION_NAMES].sort());
    expect(await answers()).toEqual(before);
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
    const write = await makeKey(boss.who, "write");
    expect(said(await api.ask(boss.who, "POST", AT, { keyId: write.id, permissions: ["runs:override", "hosts:credentials"], days: 1 }))).toBe("409 KEY_PERMISSION_TIER_TOO_LOW");
    expect(await whoami(write)).toEqual([]);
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
    const given = await give(boss.who, key, ["runs:override", "teams:share"]);
    expect(await names(key)).toEqual(["runs:override", "teams:share"]);
    await setRole(boss.id, "user");
    expect(await whoami(key)).toEqual([]);
    // Demoted, they give nothing more, and may still take back.
    expect(said(await api.ask(boss.who, "POST", AT, { keyId: key.id, permissions: ["runs:override"], days: 1 }))).toBe("403 ADMIN_REQUIRED");
    const share = given.find(({ name }) => name === "teams:share")?.id ?? "";
    expect(said(await api.ask(owner, "DELETE", `${AT}/${share}`))).toBe("404 KEY_PERMISSION_NOT_FOUND");
    expect(said(await api.ask(key.who, "DELETE", `${AT}/${share}`))).toMatch(/^403 /);
    await ok(boss.who, "DELETE", `${AT}/${share}`);
    await setRole(boss.id, "admin");
    expect((await whoami(key))?.map(({ name, expiresAt }) => [name, expiresAt])).toEqual(given.filter(({ name }) => name === "runs:override").map(({ name, expiresAt }) => [name, expiresAt]));
    // With the key gone nothing signs in with it, so nothing of it counts.
    await api.ask(boss.who, "DELETE", `/account/api-keys/${key.id}`);
    expect((await api.ask(key.who, "GET", "/hosts")).status).toBe(401);
    await expect(whoami(key)).rejects.toThrow();
    expect(((await ok(boss.who, "GET", AT)).keys as { id: string }[]).some(({ id }) => id === key.id)).toBe(false);
  });

  it("[TC-PDMCP-192] giving and taking back are recorded with who, the key's name and the permission, and never the key", async () => {
    const key = await makeKey(boss.who, "admin");
    const [given] = await give(boss.who, key, ["hosts:ai-cli"], 30);
    await ok(boss.who, "DELETE", `${AT}/${given?.id ?? ""}`);
    const written = rows<Record<string, unknown>>("SELECT * FROM audit_logs WHERE \"targetId\" = ? ORDER BY \"createdAt\"", key.id);
    expect(written.map(({ action }) => action).sort()).toEqual(["key.permission.give", "key.permission.revoke"]);
    for (const row of written) {
      expect([row.actorId, row.targetLabel]).toEqual([boss.id, key.name]);
      expect(JSON.parse(String(row.metadata))).toEqual({ key: { id: key.id, name: key.name }, permission: { id: given?.id, name: "hosts:ai-cli" }, expiresAt: given?.expiresAt });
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
    await give(owner, key);
    expect(await names(key)).toEqual([...KEY_PERMISSION_NAMES].sort());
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
    for (const [method, path, body] of asks) expect([method, path, (await api.ask(key.who, method, path, body)).status]).toEqual([method, path, 403]);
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
    // The same save by the person confirms it, so it was the key that did not.
    expect((await ok(owner, "PATCH", `/vm/providers/${String(made.id)}`, { confirms: saved.settingsKey })).confirmed).toBe(true);

    const credential = await ok(owner, "POST", "/host-credentials", { name: "held", kind: "env", target: "HELD", value: SECRET, targets: [] });
    const connection = await ok(owner, "POST", "/http-connections", { name: "hook", baseUrl: "https://example.com", methods: ["GET"], headers: [{ name: "X-Token", value: SECRET }] });
    for (const path of ["/host-credentials", `/host-credentials/${String(credential.id)}`, "/vm/providers", "/http-connections", `/http-connections/${String(connection.id)}/stage-values`, "/integrations/cloudflare", "/fleet/settings", "/account/settings"]) {
      expect([path, JSON.stringify((await api.ask(key.who, "GET", path)).body).includes(SECRET)]).toEqual([path, false]);
    }
  });
});
