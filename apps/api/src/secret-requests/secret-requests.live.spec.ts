import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** Secret requests asked of the running server over MCP and REST, with real accounts and keys. */

/** Wants of a request what GitHub's API wants: a user agent, and the token as a bearer token. */
function fakeGithub(token: string): { url: string; heard: string[]; stop(): void } {
  const heard: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: ({ headers, url }) => {
      const authorization = headers.get("authorization") ?? "";
      heard.push(authorization);
      if (!headers.get("user-agent")) return new Response("Request forbidden by administrative rules.", { status: 403 });
      if (authorization !== `Bearer ${token}`) return Response.json({ message: "Bad credentials", documentation_url: "https://docs.github.com/rest", status: "401" }, { status: 401 });
      return new URL(url).pathname.endsWith("/labels") ? Response.json([{ id: 1, name: "bug", color: "d73a4a", default: true, description: null }]) : Response.json([]);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, heard, stop: () => { void server.stop(true); } };
}

const TOKEN = "tk_live-7Hq2-entered-by-a-person";
const github = fakeGithub(TOKEN);
let api: LiveApi;
let admin: { id: string; who: Who };
let key: { id: string; text: string };
/** Everything an answer said, over REST and MCP. */
const answers: string[] = [];

async function send(who: Who, method: string, path: string, body?: unknown, type = "application/json"): Promise<{ status: number; code: string; body: Record<string, any>; headers: Headers }> {
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method, headers: { origin: LIVE_PAGE, ...(body === undefined ? {} : { "content-type": type }), ...who },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  answers.push(text, JSON.stringify([...response.headers]));
  let parsed: Record<string, any> = {};
  try { parsed = (JSON.parse(text) ?? {}) as Record<string, any>; } catch { /* not JSON */ }
  return { status: response.status, code: parsed.error?.code ?? "ok", body: parsed, headers: response.headers };
}
async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, any>> {
  const answer = await send(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
async function tool(name: string, args: Record<string, unknown>, credential = key.text): Promise<{ failed: boolean; text: string; json: Record<string, any> }> {
  const { body, status } = await rpc("tools/call", { name, arguments: args }, credential);
  const { result } = body as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!result) throw new Error(`MCP answered ${status} ${JSON.stringify(body).slice(0, 300)}`);
  const text = result.content.map((part) => part.text).join("\n");
  let json: Record<string, any> = {};
  try { json = JSON.parse(text) as Record<string, any>; } catch { /* an error is plain text */ }
  return { failed: result.isError === true, text, json };
}
async function rpc(method: string, params: Record<string, unknown>, credential: string): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  answers.push(text);
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return { status: response.status, body: JSON.parse(data ? data.slice("data: ".length) : text) as Record<string, any> };
}
async function cookiesOf(path: string, who: Who, body: unknown): Promise<Who> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...who }, body: JSON.stringify(body) });
  if (response.status !== 200) throw new Error(`${path}: ${response.status}`);
  const kept = new Map(response.headers.getSetCookie().map((line) => { const [pair = ""] = line.split(";"); return [pair.slice(0, pair.indexOf("=")), pair] as const; }));
  return { cookie: [...kept].filter(([name, pair]) => pair !== `${name}=`).map(([, pair]) => pair).join("; ") };
}
function file<T>(sql: string, ...values: string[]): T[] {
  const db = new Database(api.databaseFile);
  try { db.run("PRAGMA busy_timeout = 5000"); return db.query(sql).all(...values) as T[]; } finally { db.close(); }
}
const makeKey = async (who: Who, tier: string): Promise<{ id: string; text: string }> => {
  const made = await ok(who, "POST", "/account/api-keys", { name: `${tier} deploy`, tier, scopes: [] });
  return { id: String(made.id), text: String(made.key) };
};
const connect = (who: Who, name: string, baseUrl: string): Promise<Record<string, any>> =>
  ok(who, "POST", "/http-connections", { name, baseUrl, methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], internal: baseUrl.startsWith("http:"), kind: "github" });
const ask = async (target: string, header = "Authorization", credential = key.text): Promise<string> => {
  const asked = await tool("secret_request", { kind: "http-connection-header", target, settings: { header, format: "bearer" } }, credential);
  if (asked.failed) throw new Error(asked.text);
  return String(asked.json.id);
};
const digestOf = async (who: Who, id: string): Promise<string> => String((await send(who, "GET", `/secret-requests/${id}`)).body.digest);
const store = async (who: Who, id: string, value: string, more: Record<string, unknown> = {}): Promise<string> => {
  const { status, code, body } = await send(who, "POST", `/secret-requests/${id}/value`, { values: { value }, digest: await digestOf(who, id), addressConfirmed: true, ...more });
  return [status, code, body.error?.details?.state ?? body.error?.details?.problem].filter(Boolean).join(" ");
};
const MISSING = [404, "SECRET_REQUEST_NOT_FOUND"];
const PERSON = [403, "SECRET_REQUEST_PERSON_REQUIRED"];

beforeAll(async () => {
  api = await startLiveApi({ NOTIFY_PRIVATE_HOSTS: "127.0.0.1", LOG_LEVEL: "debug" });
  admin = await api.signIn(LIVE_ADMIN);
  await ok(admin.who, "PUT", "/fleet/settings", { mcpUserTokens: true });
  key = await makeKey(admin.who, "admin");
}, 30_000);
afterAll(async () => { github.stop(); await api?.stop(); });

describe("asking for a value over MCP", () => {
  it("[TC-PDMCP-535] is for a key of the admin tier, says where the value goes and until when, and has no place for a value", async () => {
    await connect(admin.who, "official", "https://api.github.com");
    const before = Date.now();
    const { failed, json } = await tool("secret_request", { kind: "http-connection-header", target: "official", settings: { header: "Authorization" } });
    expect([failed, json]).toMatchObject([false, { state: "waiting", address: "https://api.github.com", addressCheck: "official", replaces: false, settings: { header: "Authorization", format: "bearer" }, target: { name: "official" } }]);
    // The request's number and nothing else.
    expect(new URL(json.url).pathname + new URL(json.url).search + new URL(json.url).hash).toBe(`/secret-requests/${json.id}`);
    expect(Date.parse(json.expiresAt) - before).toBeWithin(14 * 60_000, 16 * 60_000);
    expect((await tool("secret_request_status", { id: json.id })).json).toMatchObject({ state: "waiting", url: json.url });

    const tools = async (credential: string): Promise<Record<string, any>[]> => (await rpc("tools/list", {}, credential)).body.result.tools as Record<string, any>[];
    const offered = (await tools(key.text)).find(({ name }) => name === "secret_request")!;
    expect(Object.keys(offered.inputSchema.properties).sort()).toEqual(["kind", "settings", "target"]);
    for (const args of [{ value: TOKEN }, { settings: { header: "Authorization", value: TOKEN } }]) {
      const sent = await tool("secret_request", { kind: "http-connection-header", target: "official", settings: { header: "Authorization" }, ...args }).catch((error: unknown) => ({ failed: true, text: String(error) }));
      expect([sent.failed, sent.text.includes(TOKEN)]).toEqual([true, false]);
    }
    for (const tier of ["read", "write"]) {
      const low = await makeKey(admin.who, tier);
      expect((await tools(low.text)).some(({ name }) => name === "secret_request")).toBe(false);
      expect((await tool("secret_request", { kind: "http-connection-header", target: "official", settings: { header: "Authorization" } }, low.text).catch(() => ({ failed: true }))).failed).toBe(true);
    }
  });

  it("[TC-PDMCP-537] what a person enters reaches the GitHub of a connection that an AI made", async () => {
    expect((await tool("http_connection_create", { name: "hub", baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github" })).failed).toBe(false);
    const [made] = ((await ok(admin.who, "GET", "/http-connections")).connections as Record<string, any>[]).filter(({ name }) => name === "hub");
    // The test's GitHub is on this machine, which only a person may point a connection at.
    await ok(admin.who, "PUT", `/http-connections/${made!.id}`, { name: "hub", baseUrl: github.url, methods: made!.methods, headers: [], internal: true, kind: "github" });
    const labels = (): Promise<{ status: number; body: Record<string, any> }> => send(admin.who, "GET", `/http-connections/${made!.id}/stage-values?project=acme/app`);
    expect((await labels()).status).not.toBe(200);

    const id = await ask("hub");
    const view = await send(admin.who, "GET", `/secret-requests/${id}`);
    expect([view.status, view.headers.get("cache-control"), view.body]).toMatchObject([200, "no-store", {
      id, kind: "http-connection-header", state: "waiting", address: github.url, addressCheck: "not-official", target: { type: "http-connection", id: made!.id, name: "hub" }, replaces: false,
      fields: [{ name: "value", maxLength: 4096 }], detail: { header: "Authorization", format: "bearer", connection: { kind: "github", internal: true } }, requestedBy: { keyName: "admin deploy" }, organization: null, endedAt: null,
    }]);
    // It says GitHub and is another address: the person has to say that it is right.
    expect(await store(admin.who, id, TOKEN, { addressConfirmed: false })).toBe("409 SECRET_REQUEST_ADDRESS_UNCONFIRMED");
    const stored = await send(admin.who, "POST", `/secret-requests/${id}/value`, { values: { value: ` ${TOKEN}\t` }, digest: await digestOf(admin.who, id), addressConfirmed: true });
    expect([stored.status, stored.headers.get("cache-control"), stored.body]).toMatchObject([200, "no-store", { id, state: "stored", replaced: false }]);

    github.heard.length = 0;
    const answer = await labels();
    expect([answer.status, JSON.stringify(answer.body).includes("bug"), new Set(github.heard)]).toEqual([200, true, new Set([`Bearer ${TOKEN}`])]);
    expect((await tool("secret_request_status", { id })).json).toMatchObject({ state: "stored" });
  });
});

describe("who enters a value", () => {
  it("[TC-PDMCP-538] is the key's own person, signed in as themselves; nobody else sees the request either", async () => {
    await connect(admin.who, "mine", "https://api.github.com");
    const other = await api.signIn("second@example.com");
    await ok(admin.who, "POST", "/api/auth/admin/set-role", { userId: other.id, role: "admin" });
    const second = await api.signIn("second@example.com");

    const verifier = "v".repeat(64);
    const state = "s".repeat(43);
    const { code } = await ok(admin.who, "POST", "/api/auth/mobile/authorize", { client_id: "pdmux-ios", state, code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    const phone = await cookiesOf("/mobile/token", {}, { client_id: "pdmux-ios", state, code, code_verifier: verifier });

    const id = await ask("mine");
    for (const [what, who, refusal] of [
      ["another administrator", second.who, MISSING],
      ["the key", { "x-api-key": key.text }, PERSON],
      ["the phone app", phone, PERSON],
      ["nobody", {}, [401, "AUTH_REQUIRED"]],
    ] as const) {
      for (const [method, path, body] of [["GET", `/secret-requests/${id}`, undefined], ["POST", `/secret-requests/${id}/value`, { values: { value: TOKEN } }]] as const) {
        const answer = await send(who, method, path, body);
        expect([what, method, answer.status, answer.code]).toEqual([what, method, ...refusal]);
        // Who is not signed in is refused before the route.
        if (what !== "nobody") expect(answer.headers.get("cache-control")).toBe("no-store");
        expect(JSON.stringify(answer.body)).not.toMatch(/mine|github/);
      }
    }

    // Opened by an administrator: as that person's session, and still not theirs.
    let plain = await api.signIn("plain@example.com");
    const opened = await cookiesOf("/admin/impersonate-user", admin.who, { userId: plain.id });
    // An administrator by now, written to the file: the route that sets a role also ends the person's sessions.
    file(`UPDATE "user" SET "role" = 'admin' WHERE "id" = ?`, plain.id);
    plain = await api.signIn("plain@example.com");
    await ok(plain.who, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const theirs = await makeKey(plain.who, "admin");
    await connect(plain.who, "theirs", "https://api.github.com");
    const asked = await ask("theirs", "Authorization", theirs.text);
    for (const path of [asked, crypto.randomUUID()]) {
      const answer = await send(opened, "POST", `/secret-requests/${path}/value`, { values: { value: TOKEN } });
      expect([answer.status, answer.code]).toEqual(PERSON);
    }
    expect(await store(plain.who, asked, TOKEN)).toBe("200 ok");

    // A form of another page cannot send it with the person's cookie.
    for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
      const answer = await send(admin.who, "POST", `/secret-requests/${id}/value`, JSON.stringify({ values: { value: TOKEN }, digest: await digestOf(admin.who, id) }), type);
      expect([type, answer.status, answer.code]).toEqual([type, 400, "VALIDATION_ERROR"]);
    }
    expect(await store(admin.who, id, TOKEN)).toBe("200 ok");
    expect((await send(admin.who, "GET", "/secret-requests/not-a-number")).status).toBe(404);
  });

  it("[TC-PDMCP-540] loses it with the role or the key, and the value goes to the request's organization, not the open one", async () => {
    const organization = async (slug: string): Promise<string> => String((await ok(admin.who, "POST", "/api/auth/organization/create", { name: slug, slug })).id);
    const [acme, other] = [await organization("acme"), await organization("other")];
    // Making one opens it.
    await ok(admin.who, "POST", "/api/auth/organization/set-active", { organizationId: null });
    const joined = async (organizationId: string, userId: string, role: string): Promise<void> => {
      const found = file<{ id: string }>('SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?', organizationId, userId);
      if (found.length === 0) await ok(admin.who, "POST", "/account/org-member", { organizationId, userId, role });
      else await ok(admin.who, "POST", "/api/auth/organization/update-member-role", { organizationId, memberId: found[0]!.id, role });
    };
    let boss = await api.signIn("boss@example.com");
    const setRole = async (role: string): Promise<void> => {
      await ok(admin.who, "POST", "/api/auth/admin/set-role", { userId: boss.id, role });
      boss = await api.signIn("boss@example.com");
    };
    const open = (organizationId: string): Promise<unknown> => ok(boss.who, "POST", "/api/auth/organization/set-active", { organizationId });
    for (const place of [acme, other]) await joined(place, boss.id, "member");
    await setRole("admin");
    await open(acme);
    await ok(boss.who, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const bossKey = await makeKey(boss.who, "admin");
    const names = async (): Promise<Record<string, string[]>> => {
      const found: Record<string, string[]> = {};
      for (const place of [acme, other]) { await open(place); for (const { headerNames } of (await ok(boss.who, "GET", "/http-connections")).connections as { headerNames: string[] }[]) found[place === acme ? "acme" : "other"] = headerNames; }
      return found;
    };
    for (const place of [other, acme]) { await open(place); await connect(boss.who, "shared-name", "https://git.example.test/api/v3"); }

    const id = await ask("shared-name", "Authorization", bossKey.text);
    await setRole("user");
    await open(acme);
    expect(await store(boss.who, id, TOKEN)).toBe("403 FLEET_ADMIN_REQUIRED");
    expect((await send(boss.who, "GET", `/secret-requests/${id}`)).code).toBe("FLEET_ADMIN_REQUIRED");
    await setRole("admin");
    await open(other);
    expect((await ok(boss.who, "GET", `/secret-requests/${id}`)).organization).toEqual({ id: acme, name: "acme" });
    expect(await store(boss.who, id, TOKEN)).toBe("200 ok");
    expect(await names()).toEqual({ acme: ["Authorization"], other: [] });

    const second = await ask("shared-name", "X-Second", bossKey.text);
    await ok(boss.who, "DELETE", `/account/api-keys/${bossKey.id}`);
    expect(await store(boss.who, second, TOKEN)).toBe("409 SECRET_REQUEST_CLOSED key-unusable");
    expect((await ok(boss.who, "GET", `/secret-requests/${second}`)).state).toBe("key-unusable");
    expect((await names()).acme).toEqual(["Authorization"]);
  });
});

describe("what is left of a value", () => {
  const SECRET = "tk_546-never-to-be-seen-9fQz";
  it("[TC-PDMCP-546] is nothing: not in an answer, an error, the log, the audit log, the table or the file, as text or as base64", async () => {
    const { id: connection } = await connect(admin.who, "leaks", github.url);
    const address = (baseUrl: string): Promise<unknown> => ok(admin.who, "PUT", `/http-connections/${connection}`, { name: "leaks", baseUrl, methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], internal: true, kind: "github" });
    const first = await ask("leaks");
    expect(await store(admin.who, first, `${SECRET}\n${SECRET}`)).toBe("400 SECRET_VALUE_INVALID line-break");
    expect(await store(admin.who, first, `${SECRET}${"x".repeat(5_000)}`)).toBe("400 SECRET_VALUE_INVALID too-long");
    // Where a value was put by mistake: in a name, beside the values, in text that is no JSON, in the address of the route.
    const digest = await digestOf(admin.who, first);
    for (const body of [{ values: { [SECRET]: "a" }, digest }, { values: { value: "a" }, digest, [SECRET]: SECRET }, { values: SECRET, digest }, { values: { value: SECRET } }, { values: { value: SECRET }, digest: 1 }, `{"values":{"value":"${SECRET}"`]) {
      expect((await send(admin.who, "POST", `/secret-requests/${first}/value`, body)).status).toBe(400);
    }
    expect((await send(admin.who, "POST", `/secret-requests/${first}/value`, SECRET, "text/plain")).status).toBe(400);
    // The database fails while it writes the value.
    file("CREATE TRIGGER broken BEFORE UPDATE ON http_connections BEGIN SELECT RAISE(ABORT, 'broken for the test'); END");
    expect(await store(admin.who, first, SECRET)).toBe("500 INTERNAL_ERROR");
    file("DROP TRIGGER broken");
    expect(await store(admin.who, first, SECRET)).toBe("200 ok");
    expect(await store(admin.who, first, SECRET)).toBe("409 SECRET_REQUEST_CLOSED stored");
    await send(admin.who, "GET", `/http-connections/${connection}/stage-values?project=acme/app`);
    expect(github.heard).toContain(`Bearer ${SECRET}`);

    const second = await ask("leaks", "X-Second");
    await address("http://127.0.0.1:9/moved");
    expect(await store(admin.who, second, SECRET)).toBe("409 SECRET_REQUEST_CLOSED address-changed");
    const third = await ask("leaks", "X-Third");
    file(`UPDATE secret_requests SET "expiresAt" = '2020-01-01 00:00:00.000' WHERE id = ?`, third);
    expect(await store(admin.who, third, SECRET)).toBe("409 SECRET_REQUEST_CLOSED expired");
    for (const [id, state] of [[first, "stored"], [second, "address-changed"], [third, "expired"]] as const) {
      expect((await tool("secret_request_status", { id })).json.state).toBe(state);
      expect((await ok(admin.who, "GET", `/secret-requests/${id}`)).state).toBe(state);
    }

    const forms = [SECRET, `Bearer ${SECRET}`].flatMap((text) => [text, Buffer.from(text).toString("base64").replaceAll("=", ""), Buffer.from(text).toString("base64url")]);
    const stores = ["", "-wal"].map((end) => `${api.databaseFile}${end}`).filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1"));
    const places = {
      answers: answers.join("\n"), log: api.logs(),
      audit: JSON.stringify(file("SELECT * FROM audit_logs")), requests: JSON.stringify(file("SELECT * FROM secret_requests")), file: stores.join("\n"),
    };
    expect([places.audit.includes(first), places.requests.includes(first), places.file.includes(first)]).toEqual([true, true, true]);
    for (const [place, text] of Object.entries(places)) expect([place, forms.filter((form) => text.includes(form))]).toEqual([place, []]);
    // The log does say that something failed, so it was read.
    expect(places.log).toContain("A secret request failed");
  }, 20_000);

  it("[TC-PDMCP-547] is who asked, who answered, which key, what for and where, without the value, its length or a fingerprint", async () => {
    const { id: connection } = await connect(admin.who, "audited", "https://api.github.com");
    const stranger = await api.signIn("stranger@example.com");
    const id = await ask("audited");
    expect(await store(admin.who, id, "")).toBe("400 SECRET_VALUE_INVALID empty");
    expect(await store(stranger.who, id, "abc")).toBe("404 SECRET_REQUEST_NOT_FOUND");
    expect(await store(admin.who, id, "abcdefg")).toBe("200 ok");
    const wanted = `%${id}%`;
    const rows = await (async () => {
      // The row of a tool is written beside the answer.
      for (let turn = 0; ; turn += 1) {
        const found = file<{ action: string; actorId: string; targetId: string; targetLabel: string; metadata: string }>('SELECT * FROM audit_logs WHERE "metadata" LIKE ? ORDER BY "createdAt", "id"', wanted);
        if (found.length >= 4 || turn > 50) return found;
        await Bun.sleep(20);
      }
    })();
    const about = { requestId: id, kind: "http-connection-header", header: "Authorization", format: "bearer", address: "https://api.github.com" };
    const page = { ...about, organizationId: `personal:${admin.id}`, askedBy: { userId: admin.id, keyId: key.id, keyName: "admin deploy" } };
    const said = rows.map(({ action, actorId, targetId, targetLabel, metadata }) => ({ action, actorId, targetId, targetLabel, metadata: JSON.parse(metadata) as unknown }));
    const target = { targetId: connection, targetLabel: "audited" };
    const byAction = (action: string): unknown[] => said.filter((row) => row.action === action);
    expect(byAction("mcp.tool.secret_request")).toEqual([{ action: "mcp.tool.secret_request", actorId: admin.id, ...target, metadata: expect.objectContaining({ ...about, tokenId: key.id, keyName: "admin deploy" }) }]);
    // Whole rows: anything more about the value would be seen here.
    expect(byAction("secret-request.store")).toEqual([{ action: "secret-request.store", actorId: admin.id, ...target, metadata: { ...page, replaced: false } }]);
    expect(byAction("secret-request.refuse")).toHaveLength(2);
    expect(byAction("secret-request.refuse")).toEqual(expect.arrayContaining([
      { action: "secret-request.refuse", actorId: admin.id, ...target, metadata: { ...page, code: "SECRET_VALUE_INVALID" } },
      { action: "secret-request.refuse", actorId: stranger.id, ...target, metadata: { ...page, code: "SECRET_REQUEST_NOT_FOUND" } },
    ]));
    expect(said).toHaveLength(4);
  });
});
