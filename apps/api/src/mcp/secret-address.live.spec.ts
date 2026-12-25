import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * A stored secret goes only to the address it was entered for, asked of the running API over REST and
 * over MCP. Two servers listen: the one the secret was entered for, and another one that must never hear it.
 */

const SECRET = "tk_entered-for-the-first-address";
interface Listener { url: string; heard: string[]; stop(): void }
function listen(): Listener {
  const heard: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { heard.push(request.headers.get("authorization") ?? ""); return Response.json([]); } });
  return { url: `http://127.0.0.1:${server.port}`, heard, stop: () => { void server.stop(true); } };
}

let api: LiveApi;
let admin: Who;
let key: Who;
const first = listen();
const other = listen();

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
/** Calls an MCP tool with the key; the text it answers. */
async function tool(name: string, args: Record<string, unknown>): Promise<{ failed: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${String(key["x-api-key"])}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!result) throw new Error(`MCP answered ${response.status} ${body.slice(0, 300)}`);
  return { failed: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
}

beforeAll(async () => {
  api = await startLiveApi({ NOTIFY_PRIVATE_HOSTS: "127.0.0.1" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/fleet/settings", { mcpUserTokens: true });
  key = { "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: "admin", tier: "admin", scopes: [] })).key) };
}, 30_000);
afterAll(async () => { first.stop(); other.stop(); await api?.stop(); });

describe("a connection's saved headers", () => {
  it("[TC-PDMCP-199] are refused at another address over REST and MCP, to a person and to a key, and the connection stays as it was", async () => {
    const body = { name: "tracker", baseUrl: `${first.url}/api`, methods: ["GET", "POST", "PATCH", "DELETE"], internal: true, kind: "github" };
    const { id } = await ok(admin, "POST", "/http-connections", { ...body, headers: [{ name: "Authorization", value: SECRET }] });
    const path = `/http-connections/${String(id)}`;
    const stored = async (): Promise<unknown> => ((await ok(admin, "GET", "/http-connections")).connections as unknown[])[0];
    const before = await stored();
    const kept = [{ name: "Authorization" }];

    for (const who of [admin, key]) {
      const answer = await api.ask(who, "PUT", path, { ...body, baseUrl: other.url, headers: kept });
      expect([answer.status, answer.code]).toEqual([400, "CONNECTION_INVALID"]);
      expect(answer.body).toMatchObject({ error: { details: { problems: [{ field: "headers", code: "CONNECTION_HEADER_VALUE_REQUIRED" }] } } });
    }
    const moved = await tool("http_connection_update", { name: "tracker", baseUrl: other.url });
    expect([moved.failed, moved.text.includes("CONNECTION_HEADER_VALUE_REQUIRED")]).toEqual([true, true]);
    expect(await stored()).toEqual(before);

    // What the connection sends still goes where the value was entered for, and nowhere else.
    await api.ask(admin, "GET", `${path}/stage-values?project=acme/app`);
    expect(first.heard).toContain(SECRET);
    expect(other.heard).toEqual([]);

    // The same address keeps the value; another one is saved without the header, or with a new value.
    await ok(key, "PUT", path, { ...body, baseUrl: `${first.url}/api/`, headers: kept });
    await ok(admin, "PUT", path, { ...body, baseUrl: other.url, headers: [] });
    await ok(admin, "PUT", path, { ...body, headers: [{ name: "Authorization", value: "entered again" }] });
  });
});

describe("an internal connection", () => {
  it("[TC-PDMCP-530] is a server administrator's to make and to move over REST, and nobody's over MCP", async () => {
    const plain = (await api.signIn("somebody@example.com")).who;
    const body = { name: "inner", baseUrl: `${first.url}/api`, methods: ["GET"], headers: [], internal: true };
    const { id } = await ok(admin, "POST", "/http-connections", body);
    const path = `/http-connections/${String(id)}`;
    const refused = [403, "CONNECTION_INTERNAL_ADMIN_ONLY"];
    const asked = async (who: Who, method: string, to: string, sent: unknown): Promise<unknown[]> => { const { status, code } = await api.ask(who, method, to, sent); return [status, code]; };

    // The plain user manages the connections of a fleet of their own.
    for (const who of [key, plain]) expect(await asked(who, "POST", "/http-connections", { ...body, name: "another" })).toEqual(refused);
    expect(await asked(key, "PUT", path, { ...body, baseUrl: other.url })).toEqual(refused);
    for (const [name, args] of [["http_connection_create", { name: "another", baseUrl: body.baseUrl, methods: ["GET"], internal: true }], ["http_connection_update", { name: "inner", baseUrl: other.url }]] as const) {
      const answer = await tool(name, args);
      expect([name, answer.failed, answer.text.includes("CONNECTION_INTERNAL_ADMIN_ONLY")]).toEqual([name, true, true]);
    }
    // The site address of a Jira connection is another address it reaches.
    const site = { kind: "jira", deployment: "datacenter", methods: ["GET", "POST", "PUT"], siteUrl: "https://10.0.0.9" };
    expect(await asked(key, "PUT", path, { ...body, ...site })).toEqual(refused);
    const sited = await tool("http_connection_update", { name: "inner", ...site });
    expect([sited.failed, sited.text.includes("CONNECTION_INTERNAL_ADMIN_ONLY")]).toEqual([true, true]);
    // What the settings screen goes by.
    for (const [who, may] of [[admin, true], [key, false], [plain, false]] as const) expect((await ok(who, "GET", "/http-connections")).mayUseInternal).toBe(may);

    // The rest of it is open to a key as before, and so is switching it off.
    expect((await tool("http_connection_update", { name: "inner", methods: ["GET", "POST"] })).failed).toBe(false);
    expect((await tool("http_connection_update", { name: "inner", baseUrl: "https://tracker.example", internal: false })).failed).toBe(false);
    expect(await asked(key, "PUT", path, { ...body, baseUrl: "https://tracker.example" })).toEqual(refused);
    await ok(admin, "PUT", path, body);
    await ok(key, "DELETE", path);
  });
});

describe("a notification target's stored secret", () => {
  it("[TC-PDMCP-201] is refused at another server over REST and MCP, to a person and to a key, and the target stays as it was", async () => {
    first.heard.length = 0;
    other.heard.length = 0;
    const { id } = await ok(admin, "POST", "/admin/notifier/targets", { name: "phone", channel: "ntfy", settings: { server: first.url, topic: "ops", token: SECRET } });
    const path = `/admin/notifier/targets/${String(id)}`;
    const stored = async (): Promise<unknown> => ((await ok(admin, "GET", "/admin/notifier/targets")).targets as unknown[])[0];
    const before = await stored();

    for (const who of [admin, key]) {
      // Left out, empty and blank all mean "keep it"; an empty server is the public one.
      for (const change of [{ server: other.url }, { server: other.url, token: "" }, { server: other.url, token: "  " }, { server: "" }, { server: null }]) {
        const answer = await api.ask(who, "PATCH", path, { settings: change });
        expect([change, answer.status, answer.code]).toEqual([change, 400, "TARGET_SECRET_REQUIRED"]);
      }
    }
    const moved = await tool("notify_targets_update", { targetId: id, settings: { server: other.url } });
    expect([moved.failed, moved.text.includes("TARGET_SECRET_REQUIRED")]).toEqual([true, true]);
    expect(await stored()).toEqual(before);

    await ok(admin, "POST", `${path}/test`);
    expect(first.heard).toEqual([`Bearer ${SECRET}`]);
    expect(other.heard).toEqual([]);

    // The same server, spelled another way, keeps it, and so does any other change.
    await ok(key, "PATCH", path, { settings: { server: `${first.url}/` } });
    expect((await tool("notify_targets_update", { targetId: id, name: "phones", settings: { topic: "alerts" } })).failed).toBe(false);
    await ok(admin, "POST", `${path}/test`);
    expect(first.heard).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}`]);

    // With the token entered again, or taken away, it moves.
    await ok(admin, "PATCH", path, { settings: { server: other.url, token: "tk_for-the-other" } });
    await ok(admin, "POST", `${path}/test`);
    await ok(admin, "PATCH", path, { settings: { server: first.url, token: null } });
    await ok(admin, "POST", `${path}/test`);
    expect(other.heard).toEqual(["Bearer tk_for-the-other"]);
    expect(first.heard.at(-1)).toBe("");
  });

  it("[TC-PDMCP-534] is not kept beside an address inside the network, however it is written, over REST or MCP", async () => {
    const [server, message] = ["http://[::ffff:a9fe:a9fe]", "NOTIFY_PRIVATE_HOSTS"];
    for (const who of [admin, key]) {
      const answer = await api.ask(who, "POST", "/admin/notifier/targets", { name: "inside", channel: "ntfy", settings: { server, topic: "ops" } });
      expect([answer.status, answer.code, JSON.stringify(answer.body).includes(message)]).toEqual([400, "VALIDATION_ERROR", true]);
    }
    const answer = await tool("notify_targets_create", { name: "inside", channel: "ntfy", settings: { server, topic: "ops" } });
    expect([answer.failed, answer.text.includes(message)]).toEqual([true, true]);
  });

  it("[TC-PDMCP-342] signs nothing for another webhook URL over REST or MCP, for a person or a key, until it is entered again", async () => {
    const signed: [string, boolean][] = [];
    const hooks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { signed.push([new URL(request.url).pathname, request.headers.has("x-podokit-signature")]); return new Response("ok"); } });
    const at = (path: string): string => `http://127.0.0.1:${hooks.port}${path}`;
    try {
      const { id } = await ok(admin, "POST", "/admin/notifier/targets", { name: "hook", channel: "webhook", settings: { url: at("/first"), signingSecret: "signs-for-the-first" } });
      const path = `/admin/notifier/targets/${String(id)}`;
      for (const who of [admin, key]) {
        for (const change of [{ url: at("/other") }, { url: at("/other"), signingSecret: "" }]) {
          const answer = await api.ask(who, "PATCH", path, { settings: change });
          expect([change, answer.status, answer.code]).toEqual([change, 400, "TARGET_SECRET_REQUIRED"]);
        }
      }
      // Over MCP the URL is a secret like the other one, and is not taken at all.
      const moved = await tool("notify_targets_update", { targetId: id, settings: { url: at("/other") } });
      expect([moved.failed, moved.text.includes("NOTIFY_SECRET_NOT_ACCEPTED")]).toEqual([true, true]);
      await ok(admin, "POST", `${path}/test`);
      expect(signed).toEqual([["/first", true]]);

      await ok(admin, "PATCH", path, { settings: { url: at("/other"), signingSecret: null } });
      await ok(admin, "POST", `${path}/test`);
      await ok(key, "PATCH", path, { settings: { url: at("/third") } });
      await ok(key, "PATCH", path, { settings: { signingSecret: "signs-for-the-third" } });
      await ok(admin, "POST", `${path}/test`);
      expect(signed.slice(1)).toEqual([["/other", false], ["/third", true]]);
    } finally {
      await hooks.stop(true);
    }
  });
});
