import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { CLOUDFLARE_CHOICE } from "../integrations/cloudflare-answers.fixture";
import { keyDoors, type Json, type Key, type KeyDoors, type Said } from "../key-permissions/key-doors.fixture";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { hooked } from "./secret-request-kinds.fixture";

/** The further kinds of secret requests, asked of the running server over MCP and REST, with real accounts, keys and permissions. */

const CF = "cf_tk-546-never-to-be-seen-Qw8r";
const VALUE = "hc_546-never-to-be-seen-Lm3x";

setDefaultTimeout(30_000);

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let key: Key;
/** Everything an answer said, over REST and MCP, but the one answer that shows a new address. */
const answers: string[] = [];

async function send(who: Who, method: string, path: string, body?: unknown, shown = false): Promise<{ status: number; code: string; body: Record<string, any>; headers: Headers }> {
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method, headers: { origin: LIVE_PAGE, ...(body === undefined ? {} : { "content-type": "application/json" }), ...who }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!shown) answers.push(text, JSON.stringify([...response.headers]));
  const parsed = (text ? JSON.parse(text) : {}) as Record<string, any>;
  const { code, details } = parsed.error ?? {};
  return { status: response.status, code: [code ?? "ok", details?.state ?? details?.problem].filter(Boolean).join(" "), body: parsed, headers: response.headers };
}
async function tool(name: string, args: Json, who = key): Promise<Said> {
  const said = await doors.tool(who, name, args);
  answers.push(said.text);
  return said;
}
const ask = async (kind: string, more: Json = {}, who = key): Promise<string> => {
  const said = await tool("secret_request", { kind, ...more }, who);
  if (said.code) throw new Error(said.text);
  return String(said.body.id);
};
const digestOf = async (id: string, who = owner): Promise<string> => String((await send(who, "GET", `/secret-requests/${id}`)).body.digest);
const store = async (id: string, values: Json, who = owner): ReturnType<typeof send> => send(who, "POST", `/secret-requests/${id}/value`, { values, digest: await digestOf(id, who) });
const press = async (id: string): ReturnType<typeof send> => send(owner, "POST", `/secret-requests/${id}/value`, { values: {}, digest: await digestOf(id) }, true);
const stateOf = async (id: string): Promise<unknown> => (await tool("secret_request_status", { id })).body.state;
const hook = async (url: string, body = "{}", headers: Who = {}): Promise<number> =>
  (await fetch(`http://127.0.0.1:${api.port}${url.replace(/^\/api/, "")}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })).status;
const workflow = async (config: Json = {}): Promise<string> => String((await doors.ok(owner, "POST", "/workflows", { definition: hooked(config) })).id);
const deploy = (targets: Json[] = []): Json => ({ target: "deploy", settings: { credential: { kind: "env", target: "DEPLOY_TOKEN", targets } } });
function rows<T>(sql: string, ...values: string[]): T[] {
  const db = new Database(api.databaseFile);
  try { db.run("PRAGMA busy_timeout = 5000"); return db.query(sql).all(...values) as T[]; } finally { db.close(); }
}

beforeAll(async () => {
  api = await startLiveApi({ LIVE_CLOUDFLARE_TOKEN: CF, LOG_LEVEL: "debug" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  await doors.ok(owner, "PUT", "/account/settings", { workflowsEnabled: true });
  key = await doors.makeKey("admin");
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("Cloudflare's token, asked for over MCP", () => {
  it("[TC-PDMCP-553] is entered on the page, where the person also picks the domain and the policy", async () => {
    const id = await ask("cloudflare-token");
    const view = await send(owner, "GET", `/secret-requests/${id}`);
    expect(view.body).toMatchObject({ state: "waiting", address: "https://api.cloudflare.com/client/v4", detail: { connection: null } });
    const stranger = (await api.signIn("stranger@example.com")).who;
    for (const [who, code] of [[key.who, "SECRET_REQUEST_PERSON_REQUIRED"], [stranger, "SECRET_REQUEST_NOT_FOUND"], [{}, "AUTH_REQUIRED"]] as const) {
      expect((await send(who, "POST", `/secret-requests/${id}/choices`, { values: { apiToken: CF } })).code).toBe(code);
    }
    const choices = await send(owner, "POST", `/secret-requests/${id}/choices`, { values: { apiToken: CF } });
    expect([choices.status, choices.headers.get("cache-control"), choices.body.zones.length, choices.body.policies.length]).toEqual([200, "no-store", 2, 2]);
    expect((await send(owner, "GET", "/integrations/cloudflare")).body).not.toHaveProperty("connected");
    expect((await store(id, { apiToken: CF, ...CLOUDFLARE_CHOICE })).body).toMatchObject({ state: "stored", replaced: false });
    expect((await send(owner, "GET", "/integrations/cloudflare")).body).toMatchObject({ connected: true, baseDomain: "apps.example.com", accessPolicyName: "Team members" });
    expect(await stateOf(id)).toBe("stored");
    // Of a kind with nothing to choose, no choice is asked anywhere.
    const other = await ask("workflow-webhook", { target: await workflow() });
    expect((await send(owner, "POST", `/secret-requests/${other}/choices`, { values: { apiToken: CF } })).code).toBe("VALIDATION_ERROR");
  });
});

describe("a host's credential, asked for over MCP", () => {
  it("[TC-PDMCP-554] takes a key with hosts:credentials, when it asks and when the value is stored", async () => {
    const host = String((await doors.ok(owner, "POST", "/hosts", { label: "builder", tags: ["build"] })).id);
    const refused = await tool("secret_request", { kind: "host-credential", ...deploy([{ tag: "build" }]) });
    expect([refused.code, refused.text.includes("hosts:credentials")]).toEqual(["CREDENTIAL_PERSON_REQUIRED", true]);
    const held = await doors.give(key, "hosts:credentials");
    const id = await ask("host-credential", deploy([{ tag: "build" }]));
    expect(doors.audits("mcp.tool.secret_request").at(-1)).toMatchObject({ requestId: id, kind: "host-credential", hosts: [host], permission: { id: held.id, name: "hosts:credentials" } });
    expect((await send(owner, "GET", `/secret-requests/${id}`)).body.detail.hosts).toEqual([{ hostId: host, label: "builder", outcome: "deliver", full: false }]);

    await doors.ok(owner, "DELETE", `/account/api-key-permissions/${held.id}`);
    expect([(await store(id, { value: VALUE })).code, await stateOf(id)]).toEqual(["SECRET_REQUEST_CLOSED key-unusable", "key-unusable"]);
    expect((await doors.ok(owner, "GET", "/host-credentials")).credentials).toEqual([]);

    // Run out is the same as taken back.
    const again = await doors.give(key, "hosts:credentials");
    const second = await ask("host-credential", deploy([{ tag: "build" }]));
    doors.runOut(again.id);
    expect((await store(second, { value: VALUE })).code).toBe("SECRET_REQUEST_CLOSED key-unusable");
    await doors.give(key, "hosts:credentials");
    const third = await ask("host-credential", deploy([{ tag: "build" }]));
    // Another key of the same person hears of it only with the permission.
    const other = await doors.makeKey("admin");
    expect((await tool("secret_request_status", { id: third }, other)).code).toBe("SECRET_REQUEST_NOT_FOUND");
    expect((await store(third, { value: VALUE })).body).toMatchObject({ state: "stored", replaced: false });
    expect((await doors.ok(owner, "GET", "/host-credentials")).credentials).toMatchObject([{ name: "deploy", target: "DEPLOY_TOKEN", hosts: [{ hostId: host }] }]);
    expect(await stateOf(third)).toBe("stored");
  });
});

describe("a new address for a webhook, asked for over MCP", () => {
  it("[TC-PDMCP-557] is shown to the person who presses, and the AI hears only that it was made", async () => {
    const target = await workflow({ signature: true });
    const old = (await send(owner, "POST", `/workflows/${target}/webhook`, undefined, true)).body as { url: string; secret: string };
    const signed = (secret: string): Who => ({ "x-pdmux-signature": `sha256=${createHmac("sha256", secret).update("{}").digest("hex")}` });
    const low = await doors.makeKey("write");
    expect((await tool("secret_request", { kind: "workflow-webhook", target }, low)).text).toMatch(/not found/i);
    const stranger = await api.signIn("foreign@example.com");
    const foreign = String((await doors.ok(stranger.who, "POST", "/workflows", { definition: hooked() })).id);
    expect((await tool("secret_request", { kind: "workflow-webhook", target: foreign })).code).toBe("WORKFLOW_NOT_WEBHOOK");

    const id = await ask("workflow-webhook", { target });
    expect(await hook(old.url, "{}", signed(old.secret))).toBeLessThan(300);
    const pressed = await press(id);
    expect([pressed.status, pressed.headers.get("cache-control"), pressed.body.state]).toEqual([200, "no-store", "stored"]);
    const { url, secret } = pressed.body.webhook as { url: string; secret: string };
    expect(await hook(old.url, "{}", signed(old.secret))).toBe(404);
    // Before anything is sent to it: what the server keeps of its own accord.
    const token = url.split("/").at(-1)!;
    const again = await send(owner, "POST", `/secret-requests/${id}/value`, { values: {} });
    expect(again.code).toBe("SECRET_REQUEST_CLOSED stored");
    const status = await tool("secret_request_status", { id });
    expect(status.body).toMatchObject({ state: "stored", target: { type: "workflow" } });
    await send(owner, "GET", `/secret-requests/${id}`);
    const audit = JSON.stringify(rows("SELECT * FROM audit_logs"));
    expect(audit).toContain(id);
    for (const [place, text] of Object.entries({ answers: answers.join("\n"), audit, requests: JSON.stringify(rows("SELECT * FROM secret_requests")), log: api.logs() })) {
      expect([place, [token, secret, Buffer.from(token).toString("base64"), Buffer.from(secret).toString("base64")].filter((form) => text.includes(form))]).toEqual([place, []]);
    }
    expect(await hook(url, "{}", signed(secret))).toBeLessThan(300);
  });
});

describe("what is left of a value of the further kinds", () => {
  it("[TC-PDMCP-546] is nothing: not in an answer, an error, the log, the audit log, the table or the file, as text or as base64", async () => {
    await doors.give(key, "hosts:credentials");
    const cloudflare = await ask("cloudflare-token");
    const credential = await ask("host-credential", { target: "leaks", settings: { credential: { kind: "env", target: "LEAKS", targets: [] } } });
    // Refused as an argument, and by a sentence that does not repeat it.
    for (const args of [
      { kind: "cloudflare-token", settings: { apiToken: CF } }, { kind: "cloudflare-token", target: CF }, { kind: "host-credential", target: "x", settings: { value: VALUE } },
      { kind: "host-credential", target: "x", settings: { credential: { kind: "env", target: VALUE, targets: [] } } }, { kind: "workflow-webhook", target: VALUE },
    ]) expect([args, (await tool("secret_request", args)).code]).toEqual([args, expect.any(String)]);
    const all = { apiToken: CF, ...CLOUDFLARE_CHOICE };
    for (const [id, values] of [
      [cloudflare, { ...all, zoneId: CF }], [cloudflare, { ...all, baseDomain: CF }], [cloudflare, { ...all, accessPolicyId: CF }], [cloudflare, { ...all, apiToken: `${CF}\n${CF}` }], [cloudflare, { ...all, apiToken: `${CF}x` }], [cloudflare, { [CF]: "a" }],
      [credential, { value: `${VALUE}\0` }], [credential, { value: VALUE.repeat(700) }], [credential, { [VALUE]: "a" }],
    ] as const) expect((await store(id, values)).status).toBeGreaterThanOrEqual(400);
    await send(owner, "POST", `/secret-requests/${cloudflare}/choices`, { values: { apiToken: `${CF}x` } });
    // The database fails while it writes.
    for (const [table, event, id, values] of [["integration_connections", "UPDATE", cloudflare, all], ["host_credentials", "INSERT", credential, { value: VALUE }]] as const) {
      rows(`CREATE TRIGGER broken BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'broken for the test'); END`);
      expect([table, (await store(id, values)).code]).toEqual([table, "INTERNAL_ERROR"]);
      rows("DROP TRIGGER broken");
      expect([table, (await store(id, values)).code]).toEqual([table, "ok"]);
      expect([table, (await store(id, values)).code]).toEqual([table, "SECRET_REQUEST_CLOSED stored"]);
    }
    const forms = [CF, VALUE].flatMap((text) => [text, Buffer.from(text).toString("base64").replaceAll("=", ""), Buffer.from(text).toString("base64url")]);
    const places = {
      answers: answers.join("\n"), log: api.logs(), audit: JSON.stringify(rows("SELECT * FROM audit_logs")), requests: JSON.stringify(rows("SELECT * FROM secret_requests")),
      file: ["", "-wal"].map((end) => `${api.databaseFile}${end}`).filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1")).join("\n"),
    };
    for (const place of ["audit", "requests", "file"] as const) expect([place, places[place].includes(credential)]).toEqual([place, true]);
    for (const [place, text] of Object.entries(places)) expect([place, forms.filter((form) => text.includes(form))]).toEqual([place, []]);
    expect(places.log).toContain("A secret request failed");
  });
});
