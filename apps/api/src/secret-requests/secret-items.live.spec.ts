import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** Secrets of notification targets and VM providers, asked of the running server over MCP and entered over REST. */

const BOT = "546546:never-to-be-seen-bot-9fQz";
const PVE = "never-to-be-seen-pve-7Hq2";
const HOOK = "never-to-be-seen-hook-3kXw";

const dir = mkdtempSync(join(tmpdir(), "pdmux-secret-items-"));
/** What reached the bot's API, a webhook and the VM platform: paths, or the token. */
const heard: string[] = [];
let telegram: ReturnType<typeof Bun.serve>;
let pve: ReturnType<typeof Bun.serve>;
let certificate: string;
let api: LiveApi;
let admin: { id: string; who: Who };
let key: string;
const answers: string[] = [];

type Json = Record<string, any>;
async function send(method: string, path: string, body?: unknown, who: Who = admin.who): Promise<{ status: number; code: string; body: Json }> {
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method, headers: { origin: LIVE_PAGE, ...(body === undefined ? {} : { "content-type": "application/json" }), ...who }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  answers.push(text, JSON.stringify([...response.headers]));
  const parsed = (text ? JSON.parse(text) : {}) as Json;
  return { status: response.status, code: parsed.error?.code ?? "ok", body: parsed };
}
async function tool(name: string, args: Json): Promise<{ failed: boolean; text: string; json: Json }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  answers.push(body);
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = result.content.map((part) => part.text).join("\n");
  let json: Json = {};
  try { json = JSON.parse(text) as Json; } catch { /* an error is plain text */ }
  return { failed: result.isError === true, text, json };
}
const ask = async (kind: string, target: string, settings: Json = {}): Promise<string> => {
  const { failed, text, json } = await tool("secret_request", { kind, target, settings });
  if (failed) throw new Error(text);
  return String(json.id);
};
const store = async (id: string, values: Json): Promise<string> => {
  const { digest = "" } = (await send("GET", `/secret-requests/${id}`)).body;
  const { status, code, body } = await send("POST", `/secret-requests/${id}/value`, { values, digest });
  return [status, code, body.error?.details?.state ?? body.error?.details?.problem].filter(Boolean).join(" ");
};
const targets = async (): Promise<Json[]> => (await send("GET", "/admin/notifier/targets")).body.targets as Json[];
const providers = async (): Promise<Json[]> => (await send("GET", "/vm/providers")).body as unknown as Json[];
function file<T>(sql: string, ...values: string[]): T[] {
  const db = new Database(api.databaseFile);
  try { db.run("PRAGMA busy_timeout = 5000"); return db.query(sql).all(...values) as T[]; } finally { db.close(); }
}

beforeAll(async () => {
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=pve", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  certificate = readFileSync(join(dir, "cert.pem"), "utf8");
  telegram = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: ({ url }) => { heard.push(new URL(url).pathname); return Response.json({ ok: true, result: { message_id: 1 } }); } });
  pve = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: certificate },
    fetch: ({ headers }) => {
      const authorization = headers.get("authorization") ?? "";
      heard.push(authorization);
      // It says what it was sent, which must not come back to anybody.
      if (authorization !== `PVEAPIToken=pdmux@pve!vm=${PVE}`) return Response.json({ data: null, message: `no such token: ${authorization}` }, { status: 401 });
      return Response.json({ data: { version: "9.2.1", release: "9.2", repoid: "x" } });
    },
  });
  api = await startLiveApi({ NOTIFY_PRIVATE_HOSTS: "127.0.0.1", LOG_LEVEL: "debug", TELEGRAM_API_URL: `http://127.0.0.1:${telegram.port}` });
  admin = await api.signIn(LIVE_ADMIN);
  await send("PUT", "/fleet/settings", { mcpUserTokens: true });
  key = String((await send("POST", "/account/api-keys", { name: "admin deploy", tier: "admin", scopes: [] })).body.key);
}, 30_000);
afterAll(async () => {
  await api?.stop();
  await telegram?.stop(true);
  await pve?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("a target and a provider that an AI asked for", () => {
  it("[TC-PDMCP-550] are in no list until the person enters the secrets, and then they work", async () => {
    const bot = await tool("secret_request", { kind: "notification-target", target: "bot", settings: { channel: "telegram", settings: { chatId: "-100" } } });
    expect(bot.json).toMatchObject({ state: "waiting", address: `http://127.0.0.1:${telegram.port}`, addressCheck: "unknown", target: { type: "notification-target", id: null, name: "bot" } });
    const lab = await tool("secret_request", { kind: "vm-provider", target: "lab", settings: { baseUrl: `https://127.0.0.1:${pve.port}`, tokenId: "pdmux@pve!vm", caCertificate: certificate } });
    expect(lab.json).toMatchObject({ state: "waiting", address: `https://127.0.0.1:${pve.port}`, target: { type: "vm-provider", id: null, name: "lab" } });
    expect([await targets(), await providers(), (await tool("notify_targets_list", {})).json.targets, heard]).toEqual([[], [], [], []]);
    const { body } = await send("GET", `/secret-requests/${lab.json.id}`);
    expect(body.detail).toMatchObject({ action: "create", confirmed: false, provider: { tokenId: "pdmux@pve!vm", caFingerprint: expect.stringMatching(/^[0-9A-F:]{95}$/) } });

    expect(await store(String(bot.json.id), { botToken: BOT })).toBe("200 ok");
    const [target] = await targets();
    expect(target).toMatchObject({ name: "bot", channel: "telegram", enabled: true, settings: { chatId: "-100" }, secrets: { botToken: true } });
    expect((await send("POST", `/admin/notifier/targets/${target!.id}/test`)).body).toEqual({ ok: true });
    expect(heard.splice(0)).toEqual([`/bot${BOT}/sendMessage`]);

    expect(await store(String(lab.json.id), { tokenSecret: "wrong" })).toBe("502 VM_PROVIDER_AUTH_FAILED");
    expect(await providers()).toEqual([]);
    expect(await store(String(lab.json.id), { tokenSecret: PVE })).toBe("200 ok");
    const [provider] = await providers();
    expect(provider).toMatchObject({ name: "lab", tokenId: "pdmux@pve!vm", lastErrorCode: null, confirmed: false });
    expect((await send("POST", `/vm/providers/${provider!.id}/test`)).body).toMatchObject({ lastErrorCode: null });
    expect(heard.splice(0).slice(1)).toEqual([`PVEAPIToken=pdmux@pve!vm=${PVE}`, `PVEAPIToken=pdmux@pve!vm=${PVE}`]);
    expect((await tool("secret_request_status", { id: String(lab.json.id) })).json).toMatchObject({ state: "stored" });
  });

  it("[TC-PDMCP-555] the secrets of sign-in providers and the mail server cannot be asked for, and the AI hears why", async () => {
    for (const kind of ["oauth-provider", "smtp"]) {
      const refused = await tool("secret_request", { kind, target: "google", settings: {} });
      expect([refused.failed, refused.text.includes("password reset mail"), refused.text.includes("admin Settings page")]).toEqual([true, true, true]);
    }
  });
});

describe("what is left of their secrets", () => {
  it("[TC-PDMCP-546] is nothing: not in an answer, an error, the log, the audit log, the table or the file, as text or as base64", async () => {
    const line = (value: string): string => `${value}\n${value}`;
    // Where a secret was put by mistake: in the arguments and beside the values.
    expect((await tool("secret_request", { kind: "notification-target", target: "leaks", settings: { channel: "webhook" } })).failed).toBe(false);
    const hook = await ask("notification-target", "leaks", { channel: "webhook", secrets: ["url", "signingSecret"] });
    const url = `http://127.0.0.1:${telegram.port}/${HOOK}`;
    expect(await store(hook, { url: HOOK, signingSecret: HOOK })).toBe("400 SECRET_VALUE_INVALID not-url");
    expect(await store(hook, { url: `http://10.0.0.1/${HOOK}`, signingSecret: HOOK })).toBe("400 SECRET_VALUE_INVALID private-address");
    expect(await store(hook, { url: line(url), signingSecret: HOOK })).toBe("400 SECRET_VALUE_INVALID line-break");
    expect(await store(hook, { url, [HOOK]: HOOK })).toBe("400 VALIDATION_ERROR");
    // The database fails while it writes.
    file("CREATE TRIGGER broken BEFORE INSERT ON notify_targets BEGIN SELECT RAISE(ABORT, 'broken for the test'); END");
    expect(await store(hook, { url, signingSecret: HOOK })).toBe("500 INTERNAL_ERROR");
    file("DROP TRIGGER broken");
    expect(await store(hook, { url, signingSecret: HOOK })).toBe("200 ok");
    expect(await store(hook, { url, signingSecret: HOOK })).toBe("409 SECRET_REQUEST_CLOSED stored");
    const made = (await targets()).find(({ name }) => name === "leaks");
    expect((await send("POST", `/admin/notifier/targets/${made!.id}/test`)).body).toEqual({ ok: true });
    expect(heard).toContain(`/${HOOK}`);

    const again = await ask("notification-target", "bot");
    expect(await store(again, { botToken: line(BOT) })).toBe("400 SECRET_VALUE_INVALID line-break");
    expect(await store(again, { botToken: `${BOT}${"x".repeat(200)}` })).toBe("400 SECRET_VALUE_INVALID too-long");
    expect(await store(again, { botToken: BOT })).toBe("200 ok");

    const lab = await ask("vm-provider", "lab");
    // The platform's refusal repeats what it was sent.
    expect(await store(lab, { tokenSecret: `${PVE}-wrong` })).toBe("502 VM_PROVIDER_AUTH_FAILED");
    expect(heard).toContain(`PVEAPIToken=pdmux@pve!vm=${PVE}-wrong`);
    file(`UPDATE secret_requests SET "expiresAt" = '2020-01-01 00:00:00.000' WHERE id = ?`, lab);
    expect(await store(lab, { tokenSecret: PVE })).toBe("409 SECRET_REQUEST_CLOSED expired");
    const later = await ask("vm-provider", "lab");
    const [provider] = await providers();
    const moved = await send("PATCH", `/vm/providers/${provider!.id}`, { caCertificate: `${certificate}${certificate}`, tokenSecret: PVE });
    expect(moved.status).toBe(200);
    expect(await store(later, { tokenSecret: PVE })).toBe("409 SECRET_REQUEST_CLOSED address-changed");
    for (const id of [hook, again, lab, later]) { await tool("secret_request_status", { id }); await send("GET", `/secret-requests/${id}`); }

    const texts = [BOT, PVE, HOOK, url];
    const forms = texts.flatMap((text) => [text, Buffer.from(text).toString("base64").replaceAll("=", ""), Buffer.from(text).toString("base64url")]);
    const stores = ["", "-wal"].map((end) => `${api.databaseFile}${end}`).filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1"));
    const places = {
      answers: answers.join("\n"), log: api.logs(),
      audit: JSON.stringify(file("SELECT * FROM audit_logs")), requests: JSON.stringify(file("SELECT * FROM secret_requests")), file: stores.join("\n"),
    };
    expect([places.audit.includes(hook), places.requests.includes(hook), places.file.includes(hook), places.log.includes("A secret request failed")]).toEqual([true, true, true, true]);
    for (const [place, text] of Object.entries(places)) expect([place, forms.filter((form) => text.includes(form))]).toEqual([place, []]);
    // What was made is named in the row of the one who stored it.
    const rows = file<{ targetId: string | null; metadata: string }>(`SELECT * FROM audit_logs WHERE "action" = 'secret-request.store' AND "metadata" LIKE ?`, `%${hook}%`);
    expect(rows.map(({ targetId, metadata }) => [targetId, (JSON.parse(metadata) as Json).channel])).toEqual([[made!.id, "webhook"]]);
  }, 30_000);
});
