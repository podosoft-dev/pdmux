import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { chatHost } from "./chat-host.fixture";
import { keyDoors, type Json, type Key, type KeyDoors, type Said } from "./key-doors.fixture";

/**
 * What `teams:share` lets an API key do with team shares, asked of the running API over REST and MCP. The owner is the
 * person whose keys these are; the member is in their team and shares a host of their own to it.
 */

let api: LiveApi;
let owner: Who;
let member: Who;
let memberId: string;
let doors: KeyDoors;
let team: string;
let organizationId: string;
let mine: { host: string; workflow: string };
let theirs: { host: string; share: string };
const ok: KeyDoors["ok"] = (...asked) => doors.ok(...asked);
const makeKey: KeyDoors["makeKey"] = (...asked) => doors.makeKey(...asked);
const give: KeyDoors["give"] = (...asked) => doors.give(...asked);
const tool: KeyDoors["tool"] = (...asked) => doors.tool(...asked);
const rest: KeyDoors["rest"] = (...asked) => doors.rest(...asked);
const audits: KeyDoors["audits"] = (action) => doors.audits(action);

const NOWHERE = "00000000-0000-4000-8000-000000000000";

/** A Better Auth route, with the Origin its own check asks for. */
async function auth(path: string, body: unknown): Promise<Json> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...owner }, body: JSON.stringify(body) });
  expect([path, response.status]).toEqual([path, 200]);
  return (await response.json()) as Json;
}

const ONE_STEP = {
  schema: "pdmux.workflow/v1", name: "Nightly", inputs: [], edges: [{ id: "e1", from: "start", to: "act", when: "success" }],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "act", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 0 } }],
};

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  const boss = await api.signIn(LIVE_ADMIN);
  owner = boss.who;
  doors = keyDoors(api, owner);
  await ok(owner, "PUT", "/account/settings", { teams: true, teamSharing: true, workflowsEnabled: true });
  await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const added = await api.signIn("member@example.com");
  member = added.who;
  memberId = added.id;
  organizationId = String((await auth("/organization/create", { name: "Acme", slug: "acme" })).id);
  await auth("/organization/set-active", { organizationId });
  await ok(owner, "POST", "/account/org-member", { organizationId, userId: added.id, role: "member" });
  team = String((await auth("/organization/create-team", { name: "Blue team", organizationId })).id);
  for (const userId of [boss.id, added.id]) await ok(owner, "POST", "/account/team-member", { organizationId, teamId: team, userId });
  await auth("/organization/set-active", { organizationId: null });

  const host = String((await ok(owner, "POST", "/hosts", { label: "my box" })).id);
  const workflow = String((await ok(owner, "POST", "/workflows", { definition: ONE_STEP })).id);
  mine = { host, workflow };
  const other = String((await ok(member, "POST", "/hosts", { label: "their box" })).id);
  theirs = { host: other, share: String((await ok(member, "POST", "/shares", { resourceType: "host", hostId: other, teamId: team })).id) };
}, 60_000);
afterAll(async () => { await api?.stop(); });

const shares = async (): Promise<Json[]> => (await ok(owner, "GET", "/shares/mine")).shares as Json[];

async function confirmed(key: Key, name: string, args: Json): Promise<{ plan: Json; result: Said }> {
  const plan = await tool(key, name, args);
  expect([name, plan.body.pdmux ?? plan.text]).toEqual([name, "dry-run"]);
  return { plan: plan.body, result: await tool(key, name, plan.body.retryWith as Json) };
}

describe("a key with teams:share", () => {
  it("[TC-PDMCP-465] shares, lists, changes and revokes over REST and MCP with one answer", async () => {
    const key = await makeKey("write");
    await give(key, "teams:share");
    const resources = (await rest(key, "GET", "/shares/resources")).body;
    expect(resources).toEqual({ hosts: [{ id: mine.host, label: "my box" }], workflows: [{ id: mine.workflow, name: "Nightly" }], teams: [{ id: team, name: "Blue team" }] });
    expect((await tool(key, "share_resources_list", {})).body).toEqual(resources);

    const byRest = await rest(key, "POST", "/shares", { resourceType: "host", hostId: mine.host, teamId: team });
    expect(byRest.status).toBe(201);
    const byTool = await confirmed(key, "share_create", { resourceType: "workflow", workflowId: mine.workflow, teamId: team, level: "run" });
    expect(byTool.result.body.result).toMatchObject({ share: { workflowId: mine.workflow, level: "run", teamName: "Blue team", label: "Nightly" } });

    const listed = (await rest(key, "GET", "/shares/mine")).body;
    expect((listed.shares as Json[]).map(({ resourceType }) => resourceType)).toEqual(["host", "workflow"]);
    expect((await tool(key, "shares_mine", {})).body).toEqual(listed);
    const ofTeam = (await rest(key, "GET", `/shares?teamId=${team}`)).body;
    // Their share of their own host is in the team, and is no key's business.
    expect([(ofTeam.shares as Json[]).length, ofTeam.canManage]).toEqual([2, false]);
    expect((await tool(key, "shares_team_list", { teamId: team })).body).toEqual(ofTeam);

    const hostShare = String(byRest.body.id);
    expect((await rest(key, "PATCH", `/shares/${hostShare}`, { level: "operate" })).code).toBe("SHARE_CONFIRMATION_REQUIRED");
    expect((await rest(key, "PATCH", `/shares/${hostShare}`, { level: "operate", confirmOperate: true })).body.level).toBe("operate");
    expect((await confirmed(key, "share_update", { shareId: hostShare, level: "view" })).result.body.result).toMatchObject({ share: { id: hostShare, level: "view" } });
    expect((await rest(key, "DELETE", `/shares/${hostShare}`)).body).toEqual({ id: hostShare });
    const workflowShare = String((byTool.result.body.result as { share: Json }).share.id);
    expect((await confirmed(key, "share_revoke", { shareId: workflowShare })).result.body.result).toEqual({ id: workflowShare });
    expect(await shares()).toEqual([]);
  }, 60_000);

  it("[TC-PDMCP-466] is refused without it, with another one, after its end, by a read key and outside its scope, and told which is missing", async () => {
    const share = String((await ok(owner, "POST", "/shares", { resourceType: "host", hostId: mine.host, teamId: team })).id);
    const before = await shares();
    const asks: [string, string, unknown?][] = [
      ["GET", `/shares?teamId=${team}`], ["GET", "/shares/mine"], ["GET", "/shares/resources"], ["POST", "/shares", { resourceType: "workflow", workflowId: mine.workflow, teamId: team }],
      ["PATCH", `/shares/${share}`, { level: "operate", confirmOperate: true }], ["DELETE", `/shares/${share}`],
    ];
    const tools: [string, Json][] = [
      ["shares_team_list", { teamId: team }], ["shares_mine", {}], ["share_resources_list", {}],
      ["share_create", { resourceType: "workflow", workflowId: mine.workflow, teamId: team, confirm: true }],
      ["share_update", { shareId: share, level: "operate", confirm: true }], ["share_revoke", { shareId: share, confirm: true }],
    ];
    const key = await makeKey("write");
    const refused = async (when: string): Promise<void> => {
      for (const [method, path, body] of asks) {
        const answer = await rest(key, method, path, body);
        expect([when, method, path, answer.status, answer.code, answer.text.includes("missing permission: teams:share")]).toEqual([when, method, path, 404, "TEAM_SHARING_DISABLED", true]);
      }
      for (const [name, args] of tools) {
        const answer = await tool(key, name, args);
        expect([when, name, answer.code, answer.text.includes("missing permission: teams:share")]).toEqual([when, name, "TEAM_SHARING_DISABLED", true]);
      }
    };
    await refused("none");
    await give(key, "conversations:use");
    await refused("another");
    const { id: given } = await give(key, "teams:share");
    expect((await rest(key, "GET", "/shares/mine")).status).toBe(200);
    doors.runOut(given);
    await refused("ended");

    const reader = await makeKey("read");
    expect((await api.ask(owner, "POST", "/account/api-key-permissions", { keyId: reader.id, permissions: ["teams:share"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect(await rest(reader, "GET", "/shares/mine")).toMatchObject({ status: 404, code: "TEAM_SHARING_DISABLED" });
    expect((await tool(reader, "shares_mine", {})).text).toMatch(/not found/);

    // Made in the organization: the person's own machines are outside it.
    await auth("/organization/set-active", { organizationId });
    await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const orgKey = await makeKey("write");
    await give(orgKey, "teams:share");
    await auth("/organization/set-active", { organizationId: null });
    expect((await rest(orgKey, "GET", "/shares/resources")).body).toEqual({ hosts: [], workflows: [], teams: [] });
    expect((await rest(orgKey, "GET", "/shares/mine")).body).toEqual({ shares: [] });
    expect((await rest(orgKey, "GET", `/shares?teamId=${team}`)).body).toEqual({ shares: [], canManage: false });
    for (const [method, path, body, code] of [
      ["POST", "/shares", { resourceType: "host", hostId: mine.host, teamId: team }, "HOST_NOT_FOUND"],
      ["POST", "/shares", { resourceType: "workflow", workflowId: mine.workflow, teamId: team }, "WORKFLOW_NOT_FOUND"],
      ["PATCH", `/shares/${share}`, { level: "operate", confirmOperate: true }, "SHARE_NOT_FOUND"],
      ["DELETE", `/shares/${share}`, undefined, "SHARE_NOT_FOUND"],
    ] as const) expect([method, path, (await rest(orgKey, method, path, body)).code]).toEqual([method, path, code]);
    expect((await tool(orgKey, "share_revoke", { shareId: share, confirm: true })).code).toBe("SHARE_NOT_FOUND");
    expect(await shares()).toEqual(before);
    await ok(owner, "DELETE", `/shares/${share}`);
  }, 60_000);

  it("[TC-PDMCP-467] never reaches what others shared with its person, and cannot share it on", async () => {
    const key = await makeKey("write");
    await give(key, "teams:share");
    // The person sees it signed in, so what follows is the key's limit and not the person's.
    expect(((await ok(owner, "GET", "/hosts")) as unknown as Json[]).map(({ id }) => id)).toContain(theirs.host);
    expect(((await ok(owner, "GET", `/shares?teamId=${team}`)).shares as Json[]).map(({ id }) => id)).toContain(theirs.share);

    expect(((await rest(key, "GET", "/hosts")).body as unknown as Json[]).map(({ id }) => id)).not.toContain(theirs.host);
    expect((await rest(key, "GET", `/hosts/${theirs.host}`)).code).toBe("HOST_NOT_FOUND");
    expect((await rest(key, "GET", "/shares/sessions")).code).toBe("TEAM_SHARING_DISABLED");
    expect((await rest(key, "GET", `/shares?teamId=${team}`)).body.shares).toEqual([]);
    expect(JSON.stringify((await rest(key, "GET", "/shares/resources")).body)).not.toContain("their box");
    for (const hostId of [theirs.host, NOWHERE]) {
      expect((await rest(key, "POST", "/shares", { resourceType: "host", hostId, teamId: team })).code).toBe("HOST_NOT_FOUND");
      expect((await tool(key, "share_create", { resourceType: "host", hostId, teamId: team, confirm: true })).code).toBe("HOST_NOT_FOUND");
    }
    // The person manages the team and may revoke it signed in; their key may not.
    expect((await ok(owner, "GET", `/shares?teamId=${team}`)).canManage).toBe(true);
    for (const id of [theirs.share, NOWHERE]) {
      expect((await rest(key, "PATCH", `/shares/${id}`, { level: "view" })).code).toBe("SHARE_NOT_FOUND");
      expect((await rest(key, "DELETE", `/shares/${id}`)).code).toBe("SHARE_NOT_FOUND");
      expect((await tool(key, "share_revoke", { shareId: id, confirm: true })).code).toBe("SHARE_NOT_FOUND");
    }
    expect(((await ok(member, "GET", "/shares/mine")).shares as Json[]).map(({ id }) => id)).toEqual([theirs.share]);
  }, 60_000);

  it("[TC-PDMCP-468] without confirm a tool changes nothing and says who would gain or lose what", async () => {
    const key = await makeKey("write");
    await give(key, "teams:share");
    const args = { resourceType: "host", hostId: mine.host, teamId: team, level: "operate" };
    for (const confirm of [undefined, false]) {
      const plan = await tool(key, "share_create", confirm === undefined ? args : { ...args, confirm });
      expect(plan.body).toMatchObject({ pdmux: "dry-run", willDestroy: [{ label: "my box", note: expect.stringContaining('the team "Blue team" ("member", and whoever joins) may then type into the host, which is a shell on the machine') }] });
    }
    expect(await shares()).toEqual([]);

    const share = String((await ok(owner, "POST", "/shares", { ...args, confirmOperate: true })).id);
    const before = await shares();
    expect((await tool(key, "share_update", { shareId: share, level: "view" })).body).toMatchObject({
      pdmux: "dry-run", willDestroy: [{ note: expect.stringMatching(/goes from operate to view: .*"member".*and no longer type into the host/) }],
    });
    expect((await tool(key, "share_revoke", { shareId: share })).body).toMatchObject({
      pdmux: "dry-run", willDestroy: [{ label: "my box", note: expect.stringMatching(/"member".*can no longer type into the host, which is a shell on the machine through this share/) }],
    });
    expect(await shares()).toEqual(before);
    await ok(owner, "DELETE", `/shares/${share}`);
  }, 30_000);

  it("[TC-PDMCP-469] the share log names the key and the permission for what a key did, and nothing of the kind for the person", async () => {
    const key = await makeKey("write");
    const held = await give(key, "teams:share");
    const byKey = await rest(key, "POST", "/shares", { resourceType: "host", hostId: mine.host, teamId: team });
    const id = String(byKey.body.id);
    await rest(key, "PATCH", `/shares/${id}`, { level: "operate", confirmOperate: true });
    await confirmed(key, "share_revoke", { shareId: id });
    const own = String((await ok(owner, "POST", "/shares", { resourceType: "host", hostId: mine.host, teamId: team })).id);
    await ok(owner, "DELETE", `/shares/${own}`);

    const signed = { apiKey: { id: key.id, name: key.name }, permission: { id: held.id, name: "teams:share" } };
    for (const action of ["share.create", "share.level", "share.revoke"]) {
      expect([action, audits(action).filter(({ shareId }) => shareId === id)]).toMatchObject([action, [signed]]);
    }
    for (const action of ["share.create", "share.revoke"]) {
      const rows = audits(action).filter(({ shareId }) => shareId === own);
      expect([action, rows.length, rows[0]?.apiKey, rows[0]?.permission]).toEqual([action, 1, undefined, undefined]);
    }
    const again = (await confirmed(key, "share_create", { resourceType: "host", hostId: mine.host, teamId: team })).result.body.result as { share: Json };
    await confirmed(key, "share_update", { shareId: again.share.id, level: "operate" });
    await confirmed(key, "share_revoke", { shareId: again.share.id });
    // A plan and a confirmed call each; `share_revoke` was asked for twice.
    for (const [name, calls] of [["share_create", 2], ["share_update", 2], ["share_revoke", 4]] as const) {
      const ours = (all: Json[]): Json[] => all.filter(({ keyName }) => keyName === key.name);
      const rows = ours(await doors.auditsOnce(`mcp.tool.${name}`, (all) => ours(all).length >= calls)).slice(-2);
      expect([name, rows]).toMatchObject([name, [{ dryRun: true, permission: signed.permission }, { confirmed: true, permission: signed.permission }]]);
    }
    // What the web page's log reads.
    const log = (await ok(owner, "GET", "/audit-logs?action=share.create")) as unknown as { metadata: Json }[];
    expect(log.map(({ metadata }) => (metadata.apiKey as Json | undefined)?.name)).toContain(key.name);
  }, 30_000);

  it("[TC-PDMCP-468] names the session it would share, refuses an id the host does not report, and says what a lower level loses", async () => {
    const key = await makeKey("write");
    await give(key, "teams:share");
    const chat = await chatHost(api, doors, owner, "session box");
    const args = { resourceType: "session", hostId: chat.hostId, sessionKey: chat.sessionKey, teamId: team };
    const named = { pdmux: "dry-run", willDestroy: [{ label: "session box agent on session box" }] };
    expect((await tool(key, "share_create", args)).body).toMatchObject(named);
    for (const confirm of [false, true]) {
      expect((await tool(key, "share_create", { ...args, sessionKey: NOWHERE, confirm })).code).toBe("SESSION_NOT_FOUND");
      // A host that is not theirs to share answers as before, whatever the session.
      expect((await tool(key, "share_create", { ...args, hostId: theirs.host, sessionKey: NOWHERE, confirm })).code).toBe("HOST_NOT_FOUND");
    }
    expect(await shares()).toEqual([]);

    const share = String((await ok(owner, "POST", "/shares", { ...args, level: "operate", confirmOperate: true })).id);
    expect((await tool(key, "share_create", { ...args, level: "view" })).body).toMatchObject({
      willDestroy: [{ note: expect.stringMatching(/goes from operate to view: .*and no longer type into that terminal session, which is a shell on the machine through this share/) }],
    });
    expect((await tool(key, "share_revoke", { shareId: share })).body).toMatchObject(named);
    await ok(owner, "DELETE", `/shares/${share}`);
  }, 30_000);

  it("[TC-PDMCP-468] a plan names nobody who has left the organization", async () => {
    const key = await makeKey("write");
    await give(key, "teams:share");
    const plan = async (): Promise<unknown> => (await tool(key, "share_create", { resourceType: "host", hostId: mine.host, teamId: team })).body.willDestroy;
    expect(await plan()).toMatchObject([{ note: expect.stringContaining('("member", and whoever joins)') }]);
    // The organization's membership ends and the team's row stays behind.
    const db = new Database(api.databaseFile);
    try {
      db.run("PRAGMA busy_timeout = 5000");
      expect(db.query('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').run(memberId, organizationId).changes).toBe(1);
    } finally { db.close(); }
    expect(await plan()).toMatchObject([{ note: expect.stringContaining("(nobody besides you yet, and whoever joins)") }]);
  }, 30_000);
});
