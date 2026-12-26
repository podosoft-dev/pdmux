import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { chatHost, said } from "./chat-host.fixture";
import { AT, keyDoors, type Json, type Key, type KeyDoors, type Said } from "./key-doors.fixture";

/** What `conversations:use` lets an API key do with conversations, asked of the running API over REST and MCP. */

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let chat: Awaited<ReturnType<typeof chatHost>>;
const ok: KeyDoors["ok"] = (...asked) => doors.ok(...asked);
const makeKey: KeyDoors["makeKey"] = (...asked) => doors.makeKey(...asked);
const give: KeyDoors["give"] = (...asked) => doors.give(...asked);
const tool: KeyDoors["tool"] = (...asked) => doors.tool(...asked);
const rest: KeyDoors["rest"] = (...asked) => doors.rest(...asked);
const audits: KeyDoors["audits"] = (action) => doors.audits(action);

const NOWHERE = "00000000-0000-4000-8000-000000000000";
const SECRET = "what a colleague wrote";
const PROMPT = "run the build again";

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await ok(owner, "PUT", "/account/settings", { teams: true, teamSharing: true, automationEnabled: true });
  await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  chat = await chatHost(api, doors, owner, "build box");
}, 60_000);
afterAll(async () => { await api?.stop(); });

/** The session's chat, connected by the person when it is not yet. */
async function connected(of: Awaited<ReturnType<typeof chatHost>>): Promise<string> {
  const all = (await ok(owner, "GET", "/conversations")).conversations as Json[];
  const open = all.find((each) => each.sessionKey === of.sessionKey && each.state !== "ended");
  return String((open ?? ((await ok(owner, "POST", "/conversations", of.target)).conversation as Json)).id);
}

/** As `rest`, without its short patience: a prompt is answered when the host has said how it went. */
async function typedByRest(key: Key, path: string, body: Json, status = 200): Promise<Json> {
  const response = await fetch(`http://127.0.0.1:${api.port}${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...key.who }, body: JSON.stringify(body) });
  expect(response.status).toBe(status);
  return (await response.json()) as Json;
}

/** The value without what differs from one call to the next. */
const steady = (value: unknown, also: string[] = []): unknown => JSON.parse(JSON.stringify(value, (field, inner: unknown) =>
  (["id", "commandId", "requestId", "createdAt", "sentAt", "finishedAt", "updatedAt", "since", "via", ...also].includes(field) ? null : inner)));

async function confirmed(key: Key, name: string, args: Json): Promise<{ plan: Json; result: Said }> {
  const plan = await tool(key, name, args);
  expect([name, plan.body.pdmux ?? plan.text]).toEqual([name, "dry-run"]);
  return { plan: plan.body, result: await tool(key, name, plan.body.retryWith as Json) };
}

describe("a key with conversations:use", () => {
  it("[TC-PDMCP-460] [TC-PDMCP-463] connects, reads, sends and disconnects over REST and MCP with one answer; what it sends is kept under the person and the key, and no audit row has the text", async () => {
    const key = await makeKey("write");
    const held = await give(key, "conversations:use");
    const made = await rest(key, "POST", "/conversations", chat.target);
    const id = String((made.body.conversation as Json).id);
    said(api, id, "assistant", SECRET);

    const listed = await rest(key, "GET", "/conversations");
    expect((listed.body.conversations as Json[]).map((each) => each.id)).toEqual([id]);
    expect((await tool(key, "conversations_list", {})).body).toEqual(listed.body);
    const read = await rest(key, "GET", `/conversations/${id}`);
    expect(read.body.messages).toMatchObject([{ role: "assistant", text: SECRET }]);
    expect((await tool(key, "conversation_get", { conversationId: id })).body).toEqual(read.body);

    const byRest = await typedByRest(key, `/conversations/${id}/send`, { text: PROMPT, requestId: crypto.randomUUID() }, 202);
    expect(await until(() => chat.typed.length === 1)).toBe(true);
    // The AI rests again, in a later second than it began: one prompt for one turn.
    await Bun.sleep(1_100);
    await chat.report();
    const byTool = await confirmed(key, "conversation_send", { conversationId: id, text: PROMPT });
    expect([byTool.result.code, byTool.result.text.slice(0, 300)]).toEqual([null, expect.any(String)]);
    // Its turn can come while it is answered.
    const moves = ["until", "status", "attempts"];
    expect(steady(byTool.result.body.result, moves)).toEqual(steady(byRest, moves));
    expect(byRest.outgoing).toMatchObject({ text: PROMPT, state: "waiting", mine: true });
    expect(await until(() => chat.typed.length === 2)).toBe(true);
    expect((byRest.dispatch as Json).requestedByName).toBe(`Administrator (API key ${key.name})`);
    expect((byTool.result.body.result as { dispatch: Json }).dispatch.requestedByName).toBe(`Administrator (API key ${key.name})`);
    expect(chat.typed.map((each) => each.text)).toEqual([PROMPT, PROMPT]);
    // The same confirmed call again types nothing.
    expect((await tool(key, "conversation_send", byTool.plan.retryWith as Json)).code).toBe("CONVERSATION_DUPLICATE");
    expect(chat.typed).toHaveLength(2);

    const asks = (askId: string): Promise<void> => chat.report("waiting", { id: askId, kind: "permission", text: "read a file", questions: [] });
    await asks("q1");
    const answeredByRest = await typedByRest(key, `/conversations/${id}/answer`, { askId: "q1", decision: "approve", requestId: crypto.randomUUID() });
    await asks("q2");
    const answeredByTool = await confirmed(key, "conversation_answer", { conversationId: id, askId: "q2", decision: "approve" });
    expect(answeredByTool.plan.willDestroy).toMatchObject([{ note: expect.stringContaining("read a file") }]);
    expect(steady(answeredByTool.result.body.result)).toEqual(steady(answeredByRest));
    expect(chat.typed.slice(2).map((each) => each.askId)).toEqual(["q1", "q2"]);
    await chat.report();

    expect((await rest(key, "POST", `/conversations/${id}/disconnect`)).body).toEqual({ ok: true });
    const again = await confirmed(key, "conversation_connect", { ...chat.target });
    const second = String(((again.result.body.result as Json).conversation as Json).id);
    expect((await confirmed(key, "conversation_disconnect", { conversationId: second })).result.body.result).toEqual({ ok: true });

    const used = { permission: { id: held.id, name: "conversations:use" } };
    const mine = { apiKey: { id: key.id, name: key.name }, ...used };
    for (const action of ["conversation.connect", "conversation.disconnect", "session.dispatch.send"]) expect([action, audits(action)[0]]).toMatchObject([action, mine]);
    for (const name of ["conversation_send", "conversation_connect", "conversation_disconnect"]) {
      const rows = await doors.auditsOnce(`mcp.tool.${name}`, (all) => all.some(({ confirmed: yes }) => yes));
      expect([name, rows.filter(({ confirmed: yes }) => yes)]).toMatchObject([name, [{ keyName: key.name, ...used }]]);
    }
    // Read four times, recorded once.
    expect(audits("conversation.read")).toEqual([mine]);
    const all = JSON.stringify(["conversation.read", "conversation.connect", "conversation.disconnect", "session.dispatch.send", "mcp.tool.conversation_send"].map(audits));
    expect([all.includes(SECRET), all.includes(PROMPT)]).toEqual([false, false]);
  }, 60_000);

  it("[TC-PDMCP-460] keeps messages as long as said, for a key of the admin tier only", async () => {
    const write = await makeKey("write");
    const admin = await makeKey("admin");
    for (const key of [write, admin]) await give(key, "conversations:use");
    expect(await rest(write, "PUT", "/conversations/retention", { days: 7 })).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN(admin-tier)" });
    expect((await tool(write, "conversation_retention_set", { days: 7, confirm: true })).text).toMatch(/not found/);
    const before = (await rest(admin, "GET", "/conversations")).body.retentionDays;
    const plan = await tool(admin, "conversation_retention_set", { days: 7 });
    expect([plan.body.willDestroy, (await rest(admin, "GET", "/conversations")).body.retentionDays]).toMatchObject([[{ note: expect.stringContaining("older ones are deleted") }], before]);
    const byTool = await tool(admin, "conversation_retention_set", plan.body.retryWith as Json);
    expect(byTool.body.result).toEqual((await rest(admin, "PUT", "/conversations/retention", { days: 7 })).body);
    expect(audits("conversation.retention")[0]).toMatchObject({ days: 7, apiKey: { id: admin.id } });
  }, 30_000);

  it("[TC-PDMCP-461] is refused without it, with another one, after its end and by a read key, and told which is missing", async () => {
    const key = await makeKey("write");
    const id = await connected(chat);
    const send = { text: PROMPT, requestId: crypto.randomUUID() };
    const asks: [string, string, unknown?][] = [
      ["GET", "/conversations"], ["GET", `/conversations/${id}`], ["POST", "/conversations", chat.target], ["POST", `/conversations/${id}/disconnect`],
      ["PUT", "/conversations/retention", { days: 3 }], ["POST", `/conversations/${id}/send`, send],
      ["POST", `/conversations/${id}/answer`, { askId: "a", decision: "deny", requestId: crypto.randomUUID() }],
      ["POST", "/conversations/start", { hostId: chat.hostId, provider: "claude", requestId: crypto.randomUUID() }],
    ];
    const tools: [string, Json][] = [
      ["conversations_list", {}], ["conversation_get", { conversationId: id }], ["conversation_connect", chat.target], ["conversation_disconnect", { conversationId: id }],
      ["conversation_send", { conversationId: id, text: PROMPT }], ["conversation_answer", { conversationId: id, askId: "a", decision: "deny" }],
      ["conversation_start", { hostId: chat.hostId, provider: "claude" }],
    ];
    const typed = chat.typed.length;
    const refused = async (when: string): Promise<void> => {
      for (const [method, path, body] of asks) {
        const { code, text } = await rest(key, method, path, body);
        expect([when, method, path, code, text.includes("missing permission: conversations:use")]).toEqual([when, method, path, "API_KEY_FORBIDDEN(surface)", true]);
      }
      for (const [name, args] of tools) {
        for (const confirm of [false, true]) {
          const { code, text } = await tool(key, name, args.confirm === undefined && confirm ? { ...args, confirm } : args);
          expect([when, name, code, text.includes("missing permission: conversations:use")]).toEqual([when, name, "API_KEY_FORBIDDEN", true]);
          if (name === "conversations_list" || name === "conversation_get") break;
        }
      }
    };
    await refused("none");
    await give(key, "runs:override");
    await refused("another");
    const { id: given } = await give(key, "conversations:use");
    expect((await rest(key, "GET", `/conversations/${id}`)).status).toBe(200);
    doors.runOut(given);
    await refused("ended");
    expect(chat.typed).toHaveLength(typed);

    const reader = await makeKey("read");
    expect((await api.ask(owner, "POST", AT, { keyId: reader.id, permissions: ["conversations:use"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect(await rest(reader, "GET", "/conversations")).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN(surface)" });
    expect((await tool(reader, "conversations_list", {})).text).toMatch(/not found/);
  }, 60_000);

  it("[TC-PDMCP-462] reaches the conversations of the scope it was made in alone: by the list and by every address", async () => {
    const personal = await makeKey("write");
    await give(personal, "conversations:use");
    const mine = await connected(chat);
    const auth = async (path: string, body: unknown): Promise<Json> => {
      const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...owner }, body: JSON.stringify(body) });
      expect([path, response.status]).toEqual([path, 200]);
      return (await response.json()) as Json;
    };
    const organizationId = String((await auth("/organization/create", { name: "Acme", slug: "acme" })).id);
    await auth("/organization/set-active", { organizationId });
    await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const theirs = await chatHost(api, doors, owner, "team box");
    const shared = await connected(theirs);
    const orgKey = await makeKey("write");
    await give(orgKey, "conversations:use");
    // The person sees both at once, so what follows is the key's limit and not the person's.
    const ids = async (answer: Promise<Said>): Promise<unknown[]> => ((await answer).body.conversations as Json[]).map((each) => each.id);
    const all = ((await ok(owner, "GET", "/conversations")).conversations as Json[]).map((each) => each.id);
    expect(all).toEqual(expect.arrayContaining([mine, shared]));

    for (const [key, own, other, otherHost] of [[orgKey, shared, mine, chat], [personal, mine, shared, theirs]] as const) {
      const listed = await ids(rest(key, "GET", "/conversations"));
      expect([listed.includes(own), listed.includes(other)]).toEqual([true, false]);
      expect(await ids(tool(key, "conversations_list", {}))).toEqual(listed);
      for (const at of [other, NOWHERE]) {
        const id = { conversationId: at };
        const answers = [
          await rest(key, "GET", `/conversations/${at}`),
          await rest(key, "POST", `/conversations/${at}/disconnect`),
          await rest(key, "POST", `/conversations/${at}/send`, { text: PROMPT, requestId: crypto.randomUUID() }),
          await rest(key, "POST", `/conversations/${at}/answer`, { askId: "a", decision: "deny", requestId: crypto.randomUUID() }),
          await tool(key, "conversation_get", id), await tool(key, "conversation_disconnect", id),
          await tool(key, "conversation_send", { ...id, text: PROMPT, confirm: true }),
          await tool(key, "conversation_answer", { ...id, askId: "a", decision: "deny", confirm: true }),
        ];
        expect(answers.map(({ code }) => code)).toEqual(answers.map(() => "CONVERSATION_NOT_FOUND"));
      }
      expect((await rest(key, "POST", "/conversations", otherHost.target)).code).toBe("HOST_NOT_FOUND");
      expect((await rest(key, "POST", "/conversations/start", { hostId: otherHost.hostId, provider: "claude", requestId: crypto.randomUUID() })).code).toBe("HOST_NOT_FOUND");
      expect((await tool(key, "conversation_start", { hostId: otherHost.hostId, provider: "claude" })).code).toBe("HOST_NOT_FOUND");
    }
    await auth("/organization/set-active", { organizationId: null });
  }, 60_000);

  it("[TC-PDMCP-477] an answer refused before it was sent can be given again, and one that was sent never goes twice", async () => {
    const key = await makeKey("write");
    await give(key, "conversations:use");
    await chat.report();
    const id = await connected(chat);
    const askId = "held";
    await chat.report("waiting", { id: askId, kind: "permission", text: "read a file", questions: [] });
    const answer = { askId, decision: "approve", requestId: crypto.randomUUID() };
    const typed = chat.typed.length;

    const lease = await ok(owner, "POST", `/terminal/${chat.hostId}/sessions/lease`, { backend: "native", sessionId: chat.sessionKey });
    expect((await rest(key, "POST", `/conversations/${id}/answer`, answer)).code).toBe("SESSION_LEASED");
    expect(chat.typed).toHaveLength(typed);
    await ok(owner, "DELETE", `/terminal/leases/${String(lease.leaseId)}`);

    // The very same call and another, at once.
    const both = await Promise.all([answer, { ...answer, requestId: crypto.randomUUID() }].map((body) => rest(key, "POST", `/conversations/${id}/answer`, body)));
    expect(both.map(({ code }) => String(code)).sort()).toEqual(["CONVERSATION_DUPLICATE", "null"]);
    expect((await rest(key, "POST", `/conversations/${id}/answer`, { ...answer, requestId: crypto.randomUUID() })).code).toBe("CONVERSATION_DUPLICATE");
    expect(chat.typed).toHaveLength(typed + 1);
    await chat.report();
  }, 60_000);

  it("[TC-PDCOORD-347] a message that waits is stored at once over REST and MCP, taken back by its writer, and refused once the key lost its permission", async () => {
    const key = await makeKey("write");
    const held = await give(key, "conversations:use");
    await chat.report("busy", undefined, true);
    const id = await connected(chat);
    const [handed, typed] = [chat.handed.length, chat.typed.length];
    const send = async (text: string): Promise<Json> => {
      const response = await fetch(`http://127.0.0.1:${api.port}/conversations/${id}/send`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...key.who }, body: JSON.stringify({ text, requestId: crypto.randomUUID() }) });
      expect(response.status).toBe(202);
      return ((await response.json()) as { outgoing: Json }).outgoing;
    };
    const shown = async (): Promise<Json[]> => (await ok(owner, "GET", `/conversations/${id}`)).outgoing as Json[];

    const back = await send("take me back");
    expect(back).toMatchObject({ text: "take me back", state: "waiting", mine: true });
    expect((await rest(key, "GET", `/conversations/${id}`)).body.conversation).toMatchObject({ takesPrompts: true });
    expect((await rest(key, "DELETE", `/conversations/${id}/outgoing/${String(back.id)}`)).body).toEqual({ ok: true });
    expect((await rest(key, "DELETE", `/conversations/${id}/outgoing/${String(back.id)}`)).code).toBe("OUTGOING_NOT_FOUND");
    // The dispatch's own row names who wrote it; this one the key that took it back.
    expect(audits("conversation.outgoing.remove")).toEqual([{ dispatchId: back.id, apiKey: { id: key.id, name: key.name }, permission: { id: held.id, name: "conversations:use" } }]);
    expect((await rest(key, "DELETE", `/conversations/${id}/outgoing/${String(back.id)}?expect=anything`)).status).toBe(400);
    expect(await shown()).toEqual([]);

    const byTool = await confirmed(key, "conversation_send", { conversationId: id, text: PROMPT });
    expect(byTool.plan.willDestroy).toMatchObject([{ note: expect.stringContaining("the message waits here") }]);
    const told = (byTool.result.body.result as { outgoing: Json }).outgoing;
    expect([typeof told.id, told.state]).toEqual(["string", "waiting"]);
    await chat.report("idle", undefined, true);
    expect(await until(() => chat.handed.length > handed)).toBe(true);
    expect(chat.handed.at(-1)).toMatchObject({ text: PROMPT, inlet: true, submit: true });
    // Who asked, and through which key, is the server's own: the agent is not told.
    for (const own of ["as", "requestId"]) expect(chat.handed.at(-1)).not.toHaveProperty(own);
    await Bun.sleep(150);
    expect(await shown()).toMatchObject([{ id: told.id, state: "delivered" }]);
    await ok(owner, "DELETE", `/conversations/${id}/outgoing/${String(told.id)}`);

    await chat.report("busy", undefined, true);
    const late = await send("too late");
    await ok(owner, "DELETE", `${AT}/${held.id}`);
    await chat.report("idle", undefined, true);
    for (let look = 0; look < 40 && (await shown())[0]?.state === "waiting"; look += 1) await Bun.sleep(100);
    expect(await shown()).toMatchObject([{ id: late.id, state: "failed", code: "CONVERSATION_ACCESS_LOST" }]);
    expect([chat.handed.length, chat.typed.length]).toEqual([handed + 1, typed]);
    await ok(owner, "DELETE", `/conversations/${id}/outgoing/${String(late.id)}`);
    const all = JSON.stringify(["session.dispatch.send", "session.dispatch.expired", "session.dispatch.refused", "mcp.tool.conversation_send"].map(audits));
    expect(["take me back", PROMPT, "too late"].map((text) => all.includes(text))).toEqual([false, false, false]);
    await chat.report();
  }, 60_000);

  it("[TC-PDMCP-478] records a key's reading again when the permission was taken back and given anew", async () => {
    const key = await makeKey("write");
    const reads = (): unknown[] => audits("conversation.read").filter((row) => (row.apiKey as Json).id === key.id).map((row) => (row.permission as Json).id);
    const first = await give(key, "conversations:use");
    await rest(key, "GET", "/conversations");
    await rest(key, "GET", "/conversations");
    expect(reads()).toEqual([first.id]);
    await ok(owner, "DELETE", `${AT}/${first.id}`);
    const again = await give(key, "conversations:use");
    await rest(key, "GET", "/conversations");
    expect([again.id === first.id, reads()]).toEqual([false, [first.id, again.id]]);
  }, 30_000);

  it("[TC-PDMCP-479] a plan refuses what the confirmed call would be refused for: a lease, a pause and the session's switch", async () => {
    const key = await makeKey("write");
    await give(key, "conversations:use");
    await chat.report();
    const id = await connected(chat);
    const target = { backend: "native", sessionId: chat.sessionKey };
    const typed = chat.typed.length;
    const plans = async (code: string): Promise<void> => {
      await chat.report();
      expect([code, (await tool(key, "conversation_send", { conversationId: id, text: PROMPT })).code]).toEqual([code, code]);
      await chat.report("waiting", { id: code, kind: "permission", text: "read a file", questions: [] });
      expect([code, (await tool(key, "conversation_answer", { conversationId: id, askId: code, decision: "approve" })).code]).toEqual([code, code]);
    };
    const lease = await ok(owner, "POST", `/terminal/${chat.hostId}/sessions/lease`, target);
    await plans("SESSION_LEASED");
    await ok(owner, "DELETE", `/terminal/leases/${String(lease.leaseId)}`);
    await ok(owner, "PUT", "/fleet/settings", { automationPaused: true });
    await plans("AUTOMATION_PAUSED");
    await ok(owner, "PUT", "/fleet/settings", { automationPaused: false });
    await ok(owner, "POST", `/terminal/${chat.hostId}/sessions/automation`, { ...target, enabled: false });
    await plans("SESSION_AUTOMATION_OFF");
    await ok(owner, "POST", `/terminal/${chat.hostId}/sessions/automation`, { ...target, enabled: true });
    expect(chat.typed).toHaveLength(typed);
    // A plan reserved nothing: the question it was asked about can still be answered.
    const answered = await confirmed(key, "conversation_answer", { conversationId: id, askId: "SESSION_AUTOMATION_OFF", decision: "approve" });
    expect([answered.result.code, chat.typed.length]).toEqual([null, typed + 1]);
    await chat.report();
  }, 60_000);

  it("[TC-PDMCP-464] without confirm a tool that sends or changes does nothing and says where what would go", async () => {
    const key = await makeKey("write");
    await give(key, "conversations:use");
    await chat.report();
    const open = await connected(chat);
    expect((await tool(key, "conversation_connect", { ...chat.target })).code).toBe("CONVERSATION_CONNECTED");
    await ok(owner, "POST", `/conversations/${open}/disconnect`);
    const made = await tool(key, "conversation_connect", { ...chat.target });
    expect(made.body).toMatchObject({ pdmux: "dry-run", willDestroy: [{ label: "build box agent on build box", note: expect.stringContaining("stored") }] });
    const id = await connected(chat);
    const typed = chat.typed.length;
    const state = async (): Promise<unknown> => (await ok(owner, "GET", "/conversations")).conversations;
    const before = await state();
    const plans: [string, Json, Json][] = [
      ["conversation_send", { conversationId: id, text: PROMPT }, { label: "build box agent on build box", note: expect.stringContaining(`(API key ${key.name})`) }],
      ["conversation_disconnect", { conversationId: id }, { label: "build box agent on build box" }],
      ["conversation_start", { hostId: chat.hostId, provider: "claude" }, { label: "build box", note: expect.stringContaining("claude starts in it") }],
    ];
    for (const [name, args, says] of plans) expect([name, (await tool(key, name, args)).body]).toMatchObject([name, { pdmux: "dry-run", willDestroy: [says] }]);
    // An answer is judged as the real one: nothing is asked.
    expect((await tool(key, "conversation_answer", { conversationId: id, askId: "a", decision: "approve" })).code).toBe("ASK_CHANGED");
    expect([chat.typed.length, await state()]).toEqual([typed, before]);
  }, 30_000);
});
