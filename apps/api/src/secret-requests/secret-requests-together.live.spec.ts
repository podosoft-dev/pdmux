import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_REQUEST_KINDS, SECRET_REQUEST_LIMITS, type SecretRequestKind } from "@pdmux/core";

import { CLOUDFLARE_CHOICE } from "../integrations/cloudflare-answers.fixture";
import { keyDoors, type Json, type Key, type KeyDoors, type Said } from "../key-permissions/key-doors.fixture";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { hooked } from "./secret-request-kinds.fixture";

/** Every kind of secret request side by side: one key, one running server, one search for what was entered. */

setDefaultTimeout(30_000);

const HEADER = "tk_546-together-never-seen-Aa1";
const HOOK = "wh_546-together-never-seen-Bb2";
const SIGNING = "sg_546-together-never-seen-Cc3";
const PVE = "pv_546-together-never-seen-Dd4";
const CF = "cf_546-together-never-seen-Ee5";
const VALUE = "hc_546-together-never-seen-Ff6";
/** What the audit log keeps of a stored credential, for a key that may know it. */
const CREDENTIAL = { name: "together-credential", target: "TOGETHER_TOKEN" };

const dir = mkdtempSync(join(tmpdir(), "pdmux-secret-together-"));
let web: ReturnType<typeof Bun.serve>;
let pve: ReturnType<typeof Bun.serve>;
let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let key: Key;
let workflow: string;
let connection: string;
/** What each kind is asked with, a value that is refused, and one that is stored. */
let kinds: Record<SecretRequestKind, { ask: Json; wrong: Json; right: Json }>;
/** Everything an answer said, but the one that shows a new webhook address. */
const answers: string[] = [];

async function send(who: Who, method: string, path: string, body?: unknown, shown = false): Promise<{ status: number; code: string; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method, headers: { origin: LIVE_PAGE, ...(body === undefined ? {} : { "content-type": "application/json" }), ...who }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!shown) answers.push(text, JSON.stringify([...response.headers]));
  const parsed = (text ? JSON.parse(text) : {}) as Record<string, any>;
  const { code, details } = parsed.error ?? {};
  return { status: response.status, code: [code ?? "ok", details?.state].filter(Boolean).join(" "), body: parsed };
}
async function tool(name: string, args: Json, who = key): Promise<Said> {
  const said = await doors.tool(who, name, args);
  answers.push(said.text);
  return said;
}
const asked = (kind: SecretRequestKind, who = key): Promise<Said> => tool("secret_request", { kind, ...kinds[kind].ask }, who);
const ask = async (kind: SecretRequestKind): Promise<string> => {
  const said = await asked(kind);
  if (said.code) throw new Error(said.text);
  return String(said.body.id);
};
const store = async (id: string, values: Json, shown = false): ReturnType<typeof send> => {
  const { digest } = (await send(owner, "GET", `/secret-requests/${id}`)).body;
  return send(owner, "POST", `/secret-requests/${id}/value`, { values, digest, addressConfirmed: true }, shown);
};
const stateOf = async (id: string): Promise<unknown> => (await tool("secret_request_status", { id })).body.state;
function rows<T>(sql: string, ...values: string[]): T[] {
  const db = new Database(api.databaseFile);
  try { db.run("PRAGMA busy_timeout = 5000"); return db.query(sql).all(...values) as T[]; } finally { db.close(); }
}

beforeAll(async () => {
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=pve", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const caCertificate = readFileSync(join(dir, "cert.pem"), "utf8");
  web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json([]) });
  pve = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: caCertificate },
    // Its refusal repeats what it was sent.
    fetch: ({ headers }) => headers.get("authorization") === `PVEAPIToken=pdmux@pve!vm=${PVE}`
      ? Response.json({ data: { version: "9.2.1", release: "9.2", repoid: "x" } })
      : Response.json({ data: null, message: `no such token: ${headers.get("authorization")}` }, { status: 401 }),
  });
  api = await startLiveApi({ LIVE_CLOUDFLARE_TOKEN: CF, NOTIFY_PRIVATE_HOSTS: "127.0.0.1", LOG_LEVEL: "debug" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  await doors.ok(owner, "PUT", "/account/settings", { workflowsEnabled: true });
  key = await doors.makeKey("admin");
  await doors.give(key, "hosts:credentials");
  workflow = String((await doors.ok(owner, "POST", "/workflows", { definition: hooked({ signature: true }) })).id);
  // Reaches inside the server's network, which only a person may have set up.
  connection = String((await doors.ok(owner, "POST", "/http-connections", { name: "inner", baseUrl: `http://127.0.0.1:${web.port}`, methods: ["GET"], headers: [], internal: true, kind: "http" })).id);
  const token = { apiToken: CF, ...CLOUDFLARE_CHOICE };
  kinds = {
    "http-connection-header": { ask: { target: "inner", settings: { header: "Authorization", format: "bearer" } }, wrong: { value: `${HEADER}\n${HEADER}` }, right: { value: HEADER } },
    "notification-target": { ask: { target: "hook", settings: { channel: "webhook", secrets: ["url", "signingSecret"] } }, wrong: { url: HOOK, signingSecret: SIGNING }, right: { url: `http://127.0.0.1:${web.port}/${HOOK}`, signingSecret: SIGNING } },
    "vm-provider": { ask: { target: "lab", settings: { baseUrl: `https://127.0.0.1:${pve.port}`, tokenId: "pdmux@pve!vm", caCertificate } }, wrong: { tokenSecret: `${PVE}-wrong` }, right: { tokenSecret: PVE } },
    "cloudflare-token": { ask: {}, wrong: { ...token, apiToken: `${CF}-wrong` }, right: token },
    "host-credential": { ask: { target: CREDENTIAL.name, settings: { credential: { kind: "env", target: CREDENTIAL.target, targets: [] } } }, wrong: { value: `${VALUE}\0` }, right: { value: VALUE } },
    "workflow-webhook": { ask: { target: workflow }, wrong: { value: VALUE }, right: {} },
  };
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await web?.stop(true);
  await pve?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("one key that asks for every kind", () => {
  it("[TC-PDMCP-548] has five requests waiting whatever their kinds, may ask for each of them again, and one more once one is stored", async () => {
    const first = [...SECRET_REQUEST_KINDS];
    const last = first.pop();
    expect(first).toHaveLength(SECRET_REQUEST_LIMITS.waiting);
    const waiting = new Map<SecretRequestKind, string>();
    for (const kind of first) waiting.set(kind, await ask(kind));
    expect((await asked(last!)).code).toBe("SECRET_REQUEST_LIMIT");
    // Each has a place of its own: asking again ends that one and no other.
    for (const kind of first) {
      const before = waiting.get(kind)!;
      waiting.set(kind, await ask(kind));
      expect([kind, await stateOf(before)]).toEqual([kind, "replaced"]);
    }
    expect(await Promise.all([...waiting.values()].map(stateOf))).toEqual(first.map(() => "waiting"));
    expect((await asked(last!)).code).toBe("SECRET_REQUEST_LIMIT");
    // The settings page is not held to it.
    expect((await send(owner, "PUT", `/http-connections/${connection}`, { name: "inner", baseUrl: `http://127.0.0.1:${web.port}`, methods: ["GET", "POST"], headers: [], internal: true, kind: "http" })).status).toBe(200);
    expect((await store(waiting.get("http-connection-header")!, kinds["http-connection-header"].right)).code).toBe("ok");
    expect((await asked(last!)).code).toBeNull();
    // The next test asks anew.
    rows("DELETE FROM secret_requests");
  });
});

describe("what is left of the values of every kind", () => {
  const ids = {} as Record<SecretRequestKind, string>;
  let shown: { url: string; secret: string };

  it("[TC-PDMCP-546] is nothing: not in an answer, an error, the log, the audit log, the table or the file, as text or as base64", async () => {
    for (const kind of SECRET_REQUEST_KINDS) {
      const { wrong, right } = kinds[kind];
      const id = (ids[kind] = await ask(kind));
      expect([kind, (await send(owner, "GET", `/secret-requests/${id}`)).body.state]).toEqual([kind, "waiting"]);
      expect([kind, [400, 502].includes((await store(id, wrong)).status)]).toEqual([kind, true]);
      const stored = await store(id, right, kind === "workflow-webhook");
      expect([kind, stored.code, Object.keys(stored.body).includes("webhook")]).toEqual([kind, "ok", kind === "workflow-webhook"]);
      if (kind === "workflow-webhook") shown = stored.body.webhook;
      expect([kind, (await store(id, right)).code]).toEqual([kind, "SECRET_REQUEST_CLOSED stored"]);
      expect([kind, await stateOf(id), (await send(owner, "GET", `/secret-requests/${id}`)).body.state]).toEqual([kind, "stored", "stored"]);
    }

    const entered = [HEADER, `Bearer ${HEADER}`, HOOK, SIGNING, PVE, CF, VALUE, shown.url.split("/").at(-1)!, shown.secret];
    const forms = entered.flatMap((text) => [text, Buffer.from(text).toString("base64").replaceAll("=", ""), Buffer.from(text).toString("base64url")]);
    const places = {
      answers: answers.join("\n"), log: api.logs(), audit: JSON.stringify(rows("SELECT * FROM audit_logs")), requests: JSON.stringify(rows("SELECT * FROM secret_requests")),
      file: ["", "-wal"].map((end) => `${api.databaseFile}${end}`).filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1")).join("\n"),
    };
    // Each place was read, and has the request of every kind.
    for (const place of ["answers", "audit", "requests", "file"] as const) for (const kind of SECRET_REQUEST_KINDS) expect([place, kind, places[place].includes(ids[kind])]).toEqual([place, kind, true]);
    expect(places.log).toContain("/secret-requests/");
    for (const [place, text] of Object.entries(places)) expect([place, forms.filter((form) => text.includes(form))]).toEqual([place, []]);
  });

  it("[TC-PDMCP-525] a key without hosts:credentials reads the rows of every kind, and of the credential's neither its name nor its place", async () => {
    const without = await doors.makeKey("admin");
    const read = async (who: Key): Promise<[string, string]> => {
      const rest = await fetch(`http://127.0.0.1:${api.port}/audit-logs?limit=100`, { headers: { origin: LIVE_PAGE, ...who.who } });
      const mcp = await tool("audit_logs_list", { limit: 100 }, who);
      expect([rest.status, mcp.code]).toEqual([200, null]);
      return [await rest.text(), mcp.text];
    };
    for (const text of await read(without)) {
      for (const kind of SECRET_REQUEST_KINDS) expect([kind, text.includes(ids[kind])]).toEqual([kind, true]);
      expect([text.includes(CREDENTIAL.name), text.includes(CREDENTIAL.target)]).toEqual([false, false]);
    }
    for (const text of await read(key)) expect([text.includes(CREDENTIAL.name), text.includes(CREDENTIAL.target)]).toEqual([true, true]);
    // Nor by asking for it, nor how its request stands.
    expect(JSON.stringify((await tool("audit_logs_list", { target: CREDENTIAL.name }, without)).body)).not.toContain(ids["host-credential"]);
    expect((await tool("secret_request_status", { id: ids["host-credential"] }, without)).code).toBe("SECRET_REQUEST_NOT_FOUND");
    expect((await tool("secret_request_status", { id: ids["vm-provider"] }, without)).body.state).toBe("stored");
  });

  it("[TC-PDMCP-531] an internal connection takes the value where it is, and a request opens no other address to the key", async () => {
    const id = await ask("http-connection-header");
    const move = await tool("http_connection_update", { name: "inner", baseUrl: `http://127.0.0.1:${pve.port}`, headerNames: [] });
    expect([move.code, move.text.includes("CONNECTION_INTERNAL_ADMIN_ONLY")]).toEqual(["CONNECTION_INTERNAL_ADMIN_ONLY", true]);
    const { detail, address } = (await send(owner, "GET", `/secret-requests/${id}`)).body;
    expect([detail.connection.internal, address]).toEqual([true, `http://127.0.0.1:${web.port}`]);
    expect((await store(id, { value: HEADER })).body).toMatchObject({ state: "stored", replaced: true });
    const kept = ((await send(owner, "GET", "/http-connections")).body.connections as Json[]).find(({ name }) => name === "inner");
    expect(kept).toMatchObject({ id: connection, internal: true, baseUrl: `http://127.0.0.1:${web.port}`, headerNames: ["Authorization"] });
  });
});
