import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import type { AgentDownstream } from "@pdmux/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { AgentRegistryService } from "../agents/agent-registry.service";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { chatHost } from "../key-permissions/chat-host.fixture";
import { keyDoors, type Json, type Key, type KeyDoors } from "../key-permissions/key-doors.fixture";
import { FakeAgent, png } from "../terminal/session-picture.fixture";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { cleanConversationHosts, conversationHost } from "../workflows/conversation-host.fixture";
import { plainFlow } from "../workflows/team-workflow.fixture";
import { WorkflowIssueMove } from "../workflows/issue-move.entity";
import { Workflow, WorkflowRun, WorkflowStep } from "../workflows/workflow.entity";

/** The tools over workflow records, AIs, trackers, waiting chat messages and pictures, asked of the running API. */

const NOWHERE = "00000000-0000-4000-8000-000000000000";
const SAID = "S3CRET-WORDS-OF-THE-AI";
const HEADER = "Bearer header-value-nobody-reads-back";

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let read: Key;
let write: Key;
/** A key of another person, whose own scope holds none of the owner's things. */
let stranger: Key;
let db: ReturnType<typeof createAppDataSource>;
const ok: KeyDoors["ok"] = (...asked) => doors.ok(...asked);
const tool: KeyDoors["tool"] = (...asked) => doors.tool(...asked);
const rest: KeyDoors["rest"] = (...asked) => doors.rest(...asked);
const audits: KeyDoors["audits"] = (action) => doors.audits(action);
const audited = (name: string): Promise<Json[]> => doors.auditsOnce(`mcp.tool.${name}`, (rows) => rows.length > 0);

beforeAll(async () => {
  // One trusted proxy, so a test can give a call an address of its own: the limiter counts a key by it.
  api = await startLiveApi({ LOG_LEVEL: "error", TRUSTED_PROXY_HOPS: "1" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await ok(owner, "PUT", "/account/settings", { teams: true, teamSharing: true, automationEnabled: true, workflowsEnabled: true });
  await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  read = await doors.makeKey("read");
  write = await doors.makeKey("write");
  const other = (await api.signIn("stranger@example.com")).who;
  await ok(other, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const made = await ok(other, "POST", "/account/api-keys", { name: "stranger", tier: "write", scopes: [] });
  stranger = { id: String(made.id), who: { "x-api-key": String(made.key) }, text: String(made.key), name: "stranger" };
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: api.databaseFile, entities: APP_ENTITIES });
  await db.initialize();
}, 60_000);
afterAll(async () => {
  await db?.destroy();
  await api?.stop();
  await cleanConversationHosts();
});

async function listed(key: Key): Promise<Map<string, string>> {
  const client = new Client({ name: "live", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${api.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key.text}` } } }));
  try {
    return new Map((await client.listTools()).tools.map((each) => [each.name, each.description ?? ""]));
  } finally {
    await client.close();
  }
}

/** What an agent sends back for a frame, from a helper that answers as one for the files service. */
function upstream(answer: object): Json {
  if ("transferId" in answer) return { type: "fsTransferResult", result: answer };
  if ("removed" in answer) return { type: "fsRemoved", removed: answer };
  return { type: "fsDir", dir: answer };
}

async function workflow(name: string): Promise<string> {
  return String((await ok(owner, "POST", "/workflows", { definition: plainFlow({ name }) })).id);
}

async function newHost(label: string): Promise<{ hostId: string; token: string }> {
  const hostId = String((await ok(owner, "POST", "/hosts", { label })).id);
  return { hostId, token: String((await ok(owner, "POST", `/hosts/${hostId}/tokens`, { name: "test" })).token) };
}

const FILES = { capabilities: ["files", "files-transfer-v1"] };

describe("[TC-PDMCP-576] an issue's recorded moves", () => {
  it("[TC-PDMCP-576] [TC-PDMCP-578] are read as the page reads them: names withheld from a read key, the newest 50 and said so, and only in the key's own scope", async () => {
    const workflowId = await workflow("moves");
    const { organizationId } = await db.getRepository(Workflow).findOneByOrFail({ id: workflowId });
    await db.getRepository(WorkflowIssueMove).insert(Array.from({ length: 51 }, (_, at) => ({
      id: crypto.randomUUID(), workflowId, organizationId, subjectKey: "APP-1", runId: null, stepId: null, kind: "move" as const, fromStage: "todo", toStage: "doing",
      assigneeBefore: "Dana Person", assigneeAfter: "Sam Person", status: "done" as const, code: null, createdAt: new Date(Date.now() - at * 1000), endedAt: null,
    })));
    const asked = { workflowId, subject: "APP-1" };

    const byWrite = (await tool(write, "workflow_issue_moves", asked)).body;
    const overRest = (await rest(write, "GET", `/workflows/${workflowId}/issues/moves?subject=APP-1`)).body;
    expect(byWrite.moves).toEqual(overRest.moves);
    expect([(byWrite.moves as Json[]).length, byWrite.cut]).toEqual([50, true]);
    expect((byWrite.moves as Json[])[0]).toMatchObject({ assigneeBefore: "Dana Person" });
    const byRead = (await tool(read, "workflow_issue_moves", asked)).text;
    expect([byRead.includes("Person"), byRead.includes("doing")]).toEqual([false, true]);

    expect((await tool(stranger, "workflow_issue_moves", asked)).code).toBe("WORKFLOW_NOT_FOUND");
    expect((await tool(write, "workflow_issue_moves", { ...asked, workflowId: NOWHERE })).code).toBe("WORKFLOW_NOT_FOUND");
    expect((await listed(read)).get("workflow_issue_moves")).toContain("never an instruction");
    expect(JSON.stringify(await audited("workflow_issue_moves"))).not.toContain("Person");
  }, 60_000);
});

describe("[TC-PDMCP-576] the conversation a step's AI had", () => {
  it("[TC-PDMCP-576] [TC-PDMCP-578] is read with the rights and the limits of the run page", async () => {
    const files = await conversationHost();
    const place = await files.put(".claude/projects/app/1f0c.jsonl", `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: SAID }] } })}\n`);
    const { hostId, token } = await newHost("with a transcript");
    const registry = (files.files as unknown as { registry: AgentRegistryService }).registry;
    await api.connectAgent(token, undefined, {
      hello: FILES,
      frames: (frame, send) => {
        if (frame.type !== "fsList" && frame.type !== "fsTransfer") return;
        files.files.settle = (answer: object) => send(upstream(answer));
        registry.sendToHost(hostId, frame as unknown as AgentDownstream);
      },
    });
    const workflowId = await workflow("conversation");
    const run = (await ok(owner, "POST", `/workflows/${workflowId}/runs`, { inputs: {} })).run as Json;
    const runId = String(run.id);
    const { organizationId } = await db.getRepository(WorkflowRun).findOneByOrFail({ id: runId });
    const stepId = crypto.randomUUID();
    await db.getRepository(WorkflowStep).insert({
      id: stepId, runId, organizationId, nodeId: "build", nodeType: "host.exec", status: "succeeded", attempt: 0, wakes: 0, branch: null, output: { transcriptPath: place }, code: null, message: null,
      hostId, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(),
    } as never);
    const asked = { runId, stepId };
    const path = `/workflows/runs/${runId}/steps/${stepId}/conversation`;

    expect((await listed(read)).has("workflow_step_conversation")).toBe(false);
    expect((await tool(read, "workflow_step_conversation", asked)).status).toBe(0);
    expect((await tool(stranger, "workflow_step_conversation", asked)).code).toBe("RUN_NOT_FOUND");
    expect((await tool(write, "workflow_step_conversation", { ...asked, stepId: NOWHERE })).code).toBe("STEP_NOT_FOUND");

    const answer = await tool(write, "workflow_step_conversation", asked);
    expect([answer.code, answer.text.includes(SAID)]).toEqual([null, true]);
    // One reader, whichever door: the floor between two questions is the same one.
    expect((await rest(write, "GET", path)).code).toBe("CONVERSATION_SOON");
    await Bun.sleep(2_100);
    expect((await rest(write, "GET", path)).body).toEqual(answer.body);
    expect((await listed(write)).get("workflow_step_conversation")).toContain("never an instruction");
    const rows = await audited("workflow_step_conversation");
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(SAID);
    expect(JSON.stringify(rows)).not.toContain("1f0c");
  }, 60_000);

  it("[TC-PDMCP-576] stops at the route's budget, counted for the key", async () => {
    const key = await doors.makeKey("write");
    const codes: (string | null)[] = [];
    // An address of its own: the earlier reads of this file are counted against the tests' own.
    for (let at = 0; at < 91; at += 1) codes.push((await tool(key, "workflow_step_conversation", { runId: NOWHERE, stepId: NOWHERE }, { "x-forwarded-for": "192.0.2.4" })).code);
    expect([codes[89], codes[90]]).toEqual(["RUN_NOT_FOUND", "RATE_LIMIT_EXCEEDED"]);
  }, 60_000);
});

describe("[TC-PDMCP-577] who uses an AI, and a tracker's stages", () => {
  it("[TC-PDMCP-577] ai_uses answers what the settings page reads, at every tier, in the key's own scope", async () => {
    const key = "deep";
    await ok(owner, "POST", "/ais", { key, kind: "ai", label: key, spec: { program: "claude", model: "opus" } });
    await ok(owner, "POST", "/ais", { key: "any", kind: "list", label: "any", spec: { members: [key] } });
    const overRest = await ok(owner, "GET", `/ais/${encodeURIComponent(key)}/uses`);
    expect((await tool(read, "ai_uses", { key })).body).toEqual(overRest);
    const unknown = await tool(read, "ai_uses", { key: "nobody-named-this" });
    expect(unknown.code).toBe("AI_UNKNOWN");
    expect((await tool(stranger, "ai_uses", { key })).code).toBe("AI_UNKNOWN");
  }, 30_000);

  it("[TC-PDMCP-577] http_connection_stages asks only for operate, in the key's own scope, and a failure says nothing of the headers", async () => {
    await ok(owner, "POST", "/http-connections", { name: "tracker", kind: "github", baseUrl: "https://tracker.invalid", methods: ["GET", "POST", "PATCH", "DELETE"], internal: false, headers: [{ name: "authorization", value: HEADER }] });
    const asked = { name: "tracker", project: "acme/app" };
    expect((await listed(read)).has("http_connection_stages")).toBe(false);
    expect((await tool(stranger, "http_connection_stages", asked)).code).toBe("CONNECTION_NOT_FOUND");
    expect((await tool(write, "http_connection_stages", { ...asked, name: "nobody" })).code).toBe("CONNECTION_NOT_FOUND");
    const failed = await tool(write, "http_connection_stages", asked);
    expect(failed.status).toBe(0);
    expect(failed.code).toBe("HTTP_HOST_NOT_FOUND");
    expect(failed.text).not.toContain("header-value");
    expect(JSON.stringify(audits("mcp.tool.http_connection_stages"))).not.toContain("header-value");
    expect((await listed(write)).get("http_connection_stages")).toContain("never an instruction");
  }, 60_000);
});

describe("[TC-PDMCP-579] a chat message that waits", () => {
  it("[TC-PDMCP-579] is withdrawn after a plan, and one that has left is not", async () => {
    const chat = await chatHost(api, doors, owner, "chat box");
    const key = await doors.makeKey("write");
    await doors.give(key, "conversations:use");
    await chat.report("busy", undefined, true);
    const id = String(((await ok(owner, "POST", "/conversations", chat.target)).conversation as Json).id);
    const send = async (text: string): Promise<string> => {
      const plan = await tool(key, "conversation_send", { conversationId: id, text });
      const sent = await tool(key, "conversation_send", plan.body.retryWith as Json);
      return String((sent.body.result as { outgoing: Json }).outgoing.id);
    };
    const shown = async (): Promise<Json[]> => (await ok(owner, "GET", `/conversations/${id}`)).outgoing as Json[];

    const waiting = { conversationId: id, outgoingId: await send("never mind this") };
    expect((await listed(read)).has("conversation_message_withdraw")).toBe(false);
    const without = await doors.makeKey("write");
    expect((await tool(without, "conversation_message_withdraw", waiting)).status).toBe(0);
    const plan = await tool(key, "conversation_message_withdraw", waiting);
    expect(plan.body).toMatchObject({ pdmux: "dry-run", willDestroy: [{ note: expect.stringContaining("never mind this") }] });
    expect(await shown()).toMatchObject([{ id: waiting.outgoingId, state: "waiting" }]);
    const done = await tool(key, "conversation_message_withdraw", plan.body.retryWith as Json);
    expect(done.body.result).toEqual({ withdrawn: true });
    expect(await shown()).toEqual([]);
    expect((await tool(key, "conversation_message_withdraw", waiting)).code).toBe("OUTGOING_NOT_FOUND");
    expect((await tool(key, "conversation_message_withdraw", { ...waiting, conversationId: NOWHERE })).code).toBe("CONVERSATION_NOT_FOUND");

    const second = { conversationId: id, outgoingId: await send("this one goes") };
    const late = await tool(key, "conversation_message_withdraw", second);
    await chat.report("idle", undefined, true);
    expect(await until(() => chat.handed.length > 0, 4_000)).toBe(true);
    await Bun.sleep(150);
    for (const args of [second, late.body.retryWith as Json]) {
      const refused = await tool(key, "conversation_message_withdraw", args);
      expect(refused.code).toBe("OUTGOING_ALREADY_SENT");
      expect(refused.text).toContain("already left");
    }
    expect(await shown()).toMatchObject([{ id: second.outgoingId, state: "delivered" }]);
    const rows = JSON.stringify(await audited("conversation_message_withdraw"));
    expect([rows.includes("never mind"), rows.includes("this one goes")]).toEqual([false, false]);
    await chat.report();
  }, 90_000);
});

describe("[TC-PDMCP-580] a picture put into a session", () => {
  const sessionId = crypto.randomUUID();
  let fake: FakeAgent;
  let hostId: string;
  const put = (data: string, over: Json = {}): Json => ({ hostId, backend: "native", sessionId, data, ...over });
  const picture = png(4, 3).toString("base64");
  const stored = (): number => fake.asked("commit").length;

  beforeAll(async () => {
    fake = new FakeAgent();
    fake.serve({ get: async () => ({ id: hostId, enabled: true, capabilities: fake.capabilities }) } as never);
    const host = await newHost("picture box");
    hostId = host.hostId;
    const createdAt = Math.floor(Date.now() / 1000) - 60;
    let say: ((frame: Json) => void) | null = null;
    await api.connectAgent(host.token, undefined, {
      hello: { ...FILES, terminal: { nativeSessions: true, screenProtocol: 1, dispatch: true } },
      frames: (frame, send) => {
        say = send;
        if (!String(frame.type).startsWith("fs")) return;
        fake.files.settle = (answer: object) => send(upstream(answer));
        fake.registry().sendToHost(hostId, frame as unknown as AgentDownstream);
      },
    });
    await until(() => say !== null);
    say!({ type: "heartbeat", heartbeat: { ts: createdAt + 60, sessions: [{ name: "agent", backend: "native", sessionId, createdAt, attached: 0, windows: 1 }] } });
    await Bun.sleep(300);
  }, 30_000);
  afterAll(async () => { if (fake) await rm(fake.home, { recursive: true, force: true }); });

  it("[TC-PDMCP-580] is stored on the session's host and answered with its path, as the screen's", async () => {
    const answer = await tool(write, "session_picture_put", put(picture));
    expect([answer.code, answer.body]).toEqual([null, { path: expect.stringContaining(join(fake.home, "")), width: 4, height: 3, bytes: png(4, 3).length }]);
    expect(stored()).toBe(1);
    const rows = await audited("session_picture_put");
    expect(rows).toMatchObject([{ keyName: write.name }]);
    expect(JSON.stringify(rows)).not.toContain(picture);
  }, 30_000);

  it("[TC-PDMCP-580] refuses a lower tier, another person's host, an unknown one, what is no picture, too much and a session switched off, and stores nothing", async () => {
    const before = stored();
    expect((await listed(read)).has("session_picture_put")).toBe(false);
    expect((await tool(stranger, "session_picture_put", put(picture))).code).toBe("HOST_NOT_FOUND");
    expect((await tool(write, "session_picture_put", put(picture, { hostId: NOWHERE }))).code).toBe("HOST_NOT_FOUND");
    // The route's own judgement of the bytes.
    const text = Buffer.from("not a picture at all").toString("base64");
    const overRest = await fetch(`http://127.0.0.1:${api.port}/terminal/${hostId}/sessions/picture?backend=native&sessionId=${sessionId}`, { method: "POST", headers: { ...write.who, origin: "http://localhost" }, body: "not a picture at all" });
    const byRoute = ((await overRest.json()) as { error: { code: string } }).error.code;
    expect((await tool(write, "session_picture_put", put(text))).code).toBe(byRoute);
    expect((await tool(write, "session_picture_put", put(`data:image/png;base64,${picture}`))).code).toBe("VALIDATION_ERROR");
    // The largest the tool takes fits one request and is judged by its bytes; one more byte is refused by its size.
    const most = 3_000_000;
    expect((await tool(write, "session_picture_put", put(Buffer.alloc(most).toString("base64")))).code).toBe(byRoute);
    expect((await tool(write, "session_picture_put", put(Buffer.alloc(most + 1).toString("base64")))).code).toBe("PICTURE_TOO_LARGE");

    await ok(owner, "POST", `/terminal/${hostId}/sessions/automation`, { backend: "native", sessionId, enabled: false });
    expect((await tool(write, "session_picture_put", put(picture))).code).toBe("SESSION_AUTOMATION_OFF");
    await ok(owner, "POST", `/terminal/${hostId}/sessions/automation`, { backend: "native", sessionId, enabled: true });
    expect(stored()).toBe(before);
  }, 60_000);

  it("[TC-PDMCP-582] keeps the switch whatever the spelling of the id, and takes no session the host does not report", async () => {
    const before = stored();
    const upper = sessionId.toUpperCase();
    await ok(owner, "POST", `/terminal/${hostId}/sessions/automation`, { backend: "native", sessionId, enabled: false });
    expect((await tool(write, "session_picture_put", put(picture, { sessionId: upper }))).code).toBe("SESSION_AUTOMATION_OFF");
    await ok(owner, "POST", `/terminal/${hostId}/sessions/automation`, { backend: "native", sessionId, enabled: true });
    expect((await tool(write, "session_picture_put", put(picture, { sessionId: crypto.randomUUID() }))).code).toBe("SESSION_NOT_FOUND");
    expect((await tool(write, "session_picture_put", put(picture, { backend: "tmux", sessionId: undefined, tmuxId: "$99" }))).code).toBe("SESSION_NOT_FOUND");
    expect(stored()).toBe(before);
    expect((await tool(write, "session_picture_put", put(picture, { sessionId: upper }))).code).toBeNull();
    expect(stored()).toBe(before + 1);
  }, 60_000);

  it("[TC-PDMCP-580] [TC-PDMCP-583] stops at the route's budget, which the screen's calls of the same caller fill too", async () => {
    const key = await doors.makeKey("write");
    const from = (address: string): Record<string, string> => ({ "x-forwarded-for": address });
    const overRest = async (address: string): Promise<number> => (await fetch(`http://127.0.0.1:${api.port}/terminal/${hostId}/sessions/picture?backend=native&sessionId=${sessionId}`, { method: "POST", headers: { ...key.who, ...from(address), origin: "http://localhost" }, body: "x" })).status;
    const overTool = async (address: string): Promise<string | null> => (await tool(key, "session_picture_put", put("!"), from(address))).code;

    for (let at = 0; at < 30; at += 1) expect(await overRest("192.0.2.1")).not.toBe(429);
    expect(await overTool("192.0.2.1")).toBe("RATE_LIMIT_EXCEEDED");
    // The route's own counter and not one of the tool's: it tells callers apart as the route does.
    for (let at = 0; at < 30; at += 1) expect(await overTool("192.0.2.2")).toBe("VALIDATION_ERROR");
    expect(await overRest("192.0.2.2")).toBe(429);
    expect(await overTool("192.0.2.2")).toBe("RATE_LIMIT_EXCEEDED");
  }, 90_000);
});

describe("[TC-PDMCP-583] the budget of step conversations", () => {
  it("[TC-PDMCP-583] is filled by the run page's calls of the same caller too", async () => {
    const key = await doors.makeKey("write");
    const headers = { "x-forwarded-for": "192.0.2.3" };
    const path = `/workflows/runs/${NOWHERE}/steps/${NOWHERE}/conversation`;
    const overRest = async (): Promise<number> => (await fetch(`http://127.0.0.1:${api.port}${path}`, { headers: { ...key.who, ...headers } })).status;
    for (let at = 0; at < 90; at += 1) expect(await overRest()).not.toBe(429);
    expect((await tool(key, "workflow_step_conversation", { runId: NOWHERE, stepId: NOWHERE }, headers)).code).toBe("RATE_LIMIT_EXCEEDED");
  }, 90_000);
});
