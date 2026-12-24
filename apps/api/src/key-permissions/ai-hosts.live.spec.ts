import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { VERSIONS } from "../ai-cli-installs/vendor-answers.fixture";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** What an extra permission lets an API key do to the AI CLIs of hosts, asked of the running API over REST and MCP. */

type Json = Record<string, unknown>;
interface Key { id: string; who: Who; text: string; name: string }
interface Said { status: number; code: string | null; body: Json; text: string }

const AT = "/account/api-key-permissions";
const DAY = 86_400_000;
let api: LiveApi;
let owner: Who;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Json> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${String(answer.code)}`);
  return answer.body;
}
async function makeKey(tier: "read" | "write" | "admin" = "admin"): Promise<Key> {
  const name = `${tier} ${crypto.randomUUID().slice(0, 8)}`;
  const made = await ok(owner, "POST", "/account/api-keys", { name, tier, scopes: [] });
  return { id: String(made.id), who: { "x-api-key": String(made.key) }, text: String(made.key), name };
}
async function give(key: Key, ...permissions: string[]): Promise<{ id: string; name: string }> {
  const [held] = (await ok(owner, "POST", AT, { keyId: key.id, permissions, days: 7 })).permissions as { id: string; name: string }[];
  if (!held) throw new Error("nothing was given");
  return held;
}
function database<T>(work: (db: Database) => T): T {
  const db = new Database(api.databaseFile);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return work(db);
  } finally { db.close(); }
}
const audits = (action: string): Json[] => database((db) => (db.query("SELECT metadata FROM audit_logs WHERE action = ? ORDER BY \"createdAt\"").all(action) as { metadata: string }[]).map(({ metadata }) => JSON.parse(metadata) as Json));

/** A tool as a coding CLI calls it: what it answered, or its refusal. */
async function tool(key: Key, name: string, args: Json): Promise<Said> {
  const client = new Client({ name: "live", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${api.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key.text}` } } }));
  try {
    const { content, isError } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = content[0]?.text ?? "";
    if (isError) return { status: 0, code: /^([A-Z_]+):/.exec(text)?.[1] ?? null, body: {}, text };
    return { status: 200, code: null, body: JSON.parse(text) as Json, text };
  } finally { await client.close(); }
}
const rest = async (key: Key, method: string, path: string, body?: unknown): Promise<Said> => {
  const answer = await api.ask(key.who, method, path, body);
  return { ...answer, code: answer.code ?? null, text: JSON.stringify(answer.body) };
};

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("a key with hosts:ai-cli", () => {
  const INPUT = { version: VERSIONS.claude, targets: [{ tag: "build" }] };
  const CLIS = "/ai-cli-installs";
  const list = (): Promise<Json> => ok(owner, "GET", CLIS);

  it("[TC-PDMCP-404] [TC-PDMCP-406] [TC-PDMCP-407] previews, sets, sends again and removes over REST and MCP with one answer; without confirm it only says what changes where", async () => {
    const hostId = String((await ok(owner, "POST", "/hosts", { label: "build box", tags: ["build"] })).id);
    const key = await makeKey();
    const held = await give(key, "hosts:ai-cli");
    const program = { programId: "claude" };
    const preview = await rest(key, "POST", `${CLIS}/preview`, { ...program, ...INPUT });
    expect([preview.status < 300, preview.body.hosts]).toEqual([true, [{ hostId, label: "build box", by: "tag" }]]);
    expect((await tool(key, "ai_cli_install_preview", { ...program, ...INPUT })).body).toEqual(preview.body);

    /** The tool asked without confirm, which changes nothing, then as it says to ask again. */
    const confirmed = async (name: string, args: Json, says: Json[]): Promise<Json> => {
      const before = await list();
      const plan = await tool(key, name, args);
      expect([name, plan.body]).toMatchObject([name, { pdmux: "dry-run", willDestroy: says }]);
      expect(await list()).toEqual(before);
      return (await tool(key, name, plan.body.retryWith as Json)).body.result as Json;
    };
    const steady = (value: Json): unknown => JSON.parse(JSON.stringify(value, (field, inner: unknown) => (["revision", "createdAt", "updatedAt", "changedAt"].includes(field) ? null : inner)));

    const byRest: unknown[] = [];
    for (const [method, path, body] of [["PUT", `${CLIS}/claude`, INPUT], ["POST", `${CLIS}/claude/apply`, { hostId }], ["DELETE", `${CLIS}/claude`, undefined]] as const) byRest.push(steady(await ok(key.who, method, path, body)));
    const byTool = [
      steady(await confirmed("ai_cli_install_set", { ...program, ...INPUT }, [{ note: "not set yet" }, { id: hostId, label: "build box", note: `claude: none from pdmux -> ${VERSIONS.claude}` }, { type: "tag", label: "build", note: expect.stringContaining("get this tag later") }])),
      steady(await confirmed("ai_cli_install_apply", { ...program, hostId }, [{ id: hostId, note: expect.stringContaining(VERSIONS.claude) }])),
      steady(await confirmed("ai_cli_install_remove", program, [{ note: expect.stringContaining(VERSIONS.claude) }, { id: hostId, note: "claude: none yet -> removed" }])),
    ];
    expect(byTool).toEqual(byRest);
    expect((await list()).installs).toEqual([]);
    // The plan of a narrower set says who loses it.
    await ok(owner, "PUT", `${CLIS}/claude`, INPUT);
    expect((await tool(key, "ai_cli_install_set", { ...program, version: VERSIONS.claude, targets: [] })).body.willDestroy).toMatchObject([{ note: expect.stringContaining("build") }, { id: hostId, note: "claude: none yet -> removed" }]);
    // Sent again to one host, it names that one alone; to all, each.
    const other = String((await ok(owner, "POST", "/hosts", { label: "second box", tags: ["build"] })).id);
    const again = async (args: Json): Promise<unknown[]> => ((await tool(key, "ai_cli_install_apply", { ...program, ...args })).body.willDestroy as Json[]).map(({ id }) => id).sort();
    expect([await again({ hostId: other }), await again({})]).toEqual([[other], [hostId, other].sort()]);
    await ok(owner, "DELETE", `${CLIS}/claude`);

    const used = { permission: { id: held.id, name: "hosts:ai-cli" } };
    for (const [action, name] of [["ai-cli.set", "ai_cli_install_set"], ["ai-cli.apply", "ai_cli_install_apply"], ["ai-cli.remove", "ai_cli_install_remove"]] as const) {
      expect([action, audits(action)[0]]).toMatchObject([action, { apiKey: { id: key.id, name: key.name }, ...used }]);
      expect([name, audits(`mcp.tool.${name}`).filter(({ confirmed: yes }) => yes)]).toMatchObject([name, [{ keyName: key.name, ...used }]]);
    }
  }, 30_000);

  it("[TC-PDMCP-405] is refused without it, with another one, after its end, and for a host of another scope, and told which is missing", async () => {
    const key = await makeKey();
    const asks = async (each: (said: Said, door: string) => void, asked: Json = INPUT): Promise<void> => {
      for (const [method, path, body] of [["POST", `${CLIS}/preview`, { programId: "claude", ...asked }], ["PUT", `${CLIS}/claude`, asked], ["DELETE", `${CLIS}/claude`, undefined], ["POST", `${CLIS}/claude/apply`, {}]] as const) each(await rest(key, method, path, body), `${method} ${path}`);
      for (const [name, args] of [["ai_cli_install_preview", { programId: "claude", ...asked }], ["ai_cli_install_set", { programId: "claude", ...asked }], ["ai_cli_install_remove", { programId: "claude" }], ["ai_cli_install_apply", { programId: "claude" }]] as const) {
        each(await tool(key, name, args), name);
        if (name !== "ai_cli_install_preview") each(await tool(key, name, { ...args, confirm: true }), `${name} confirmed`);
      }
    };
    const refused = (when: string): Promise<void> => asks(({ code, text }, door) => {
      expect([when, door, code, text.includes("missing permission: hosts:ai-cli")]).toEqual([when, door, "AI_CLI_PERSON_REQUIRED", true]);
    });
    await refused("none");
    await give(key, "runs:override");
    await refused("another");
    const { id } = await give(key, "hosts:ai-cli");
    await asks(({ code }, door) => { expect([door, code]).not.toEqual([door, "AI_CLI_PERSON_REQUIRED"]); });
    database((db) => db.query("UPDATE api_key_permissions SET \"expiresAt\" = ? WHERE id = ?").run(new Date(Date.now() - DAY).toISOString().replace("T", " ").replace("Z", ""), id));
    await refused("ended");

    await give(key, "hosts:ai-cli");
    const other = await api.signIn("elsewhere@example.com");
    const theirs = String((await ok(other.who, "POST", "/hosts", { label: "theirs" })).id);
    const asked = { version: VERSIONS.claude, targets: [{ hostId: theirs }] };
    expect(await rest(key, "PUT", `${CLIS}/claude`, asked)).toMatchObject({ status: 404, code: "HOST_NOT_FOUND" });
    for (const confirm of [false, true]) expect((await tool(key, "ai_cli_install_set", { programId: "claude", ...asked, confirm })).code).toBe("HOST_NOT_FOUND");
    expect((await list()).installs).toEqual([]);
  }, 30_000);

  it("[TC-PDMCP-405] a key of a lower tier is not given it, is refused over REST and has no such tool", async () => {
    const key = await makeKey("write");
    expect((await api.ask(owner, "POST", AT, { keyId: key.id, permissions: ["hosts:ai-cli"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect(await rest(key, "PUT", `${CLIS}/claude`, INPUT)).toMatchObject({ status: 403, code: "AI_CLI_PERSON_REQUIRED" });
    expect((await tool(key, "ai_cli_install_set", { programId: "claude", ...INPUT, confirm: true })).text).toMatch(/not found/);
  });
});
