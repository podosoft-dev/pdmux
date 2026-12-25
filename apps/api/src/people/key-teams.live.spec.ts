import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { keyDoors, type Json, type Key, type KeyDoors, type Said } from "../key-permissions/key-doors.fixture";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * What `teams:manage` lets an API key do, asked of the running API over REST and MCP. The boss is a server administrator
 * whose keys these are: owner of Acme and of Side, and an ordinary member of Mates, which the mate owns.
 */

let api: LiveApi;
let boss: Who;
let mate: Who;
let doors: KeyDoors;
let acme: string;
let side: string;
let mates: string;
let sideTeam: string;
let matesTeam: string;
let key: Key;
const id = { boss: "", mate: "", kim: "", lee: "", stranger: "" };

const HOST = "mates secret box";
const NEEDS = "missing permission: teams:manage";

async function auth(who: Who, path: string, body: unknown): Promise<Json> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...who }, body: JSON.stringify(body) });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${path}: ${response.status} ${text}`);
  return JSON.parse(text) as Json;
}

function rows<T>(sql: string, ...given: string[]): T[] {
  const db = new Database(api.databaseFile, { readonly: true });
  try { return db.query(sql).all(...given) as T[]; } finally { db.close(); }
}

/** Puts a row in a state no route makes. */
function write(sql: string, ...given: (string | null)[]): void {
  const db = new Database(api.databaseFile);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.query(sql).run(...given);
  } finally { db.close(); }
}

/** A key of the boss, made with this organization active, or with none. */
async function keyIn(organizationId: string | null, tier: "write" | "admin" = "admin"): Promise<Key> {
  await auth(boss, "/organization/set-active", { organizationId });
  if (organizationId) await doors.ok(boss, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const made = await doors.makeKey(tier);
  await auth(boss, "/organization/set-active", { organizationId: null });
  return made;
}

const newTeam = async (who: Who, organizationId: string, name: string): Promise<string> => String((await auth(who, "/organization/create-team", { name, organizationId })).id);
const join = (organizationId: string, teamId: string, userId: string, who = boss): Promise<Json> => doors.ok(who, "POST", "/account/team-member", { organizationId, teamId, userId });
const inTeam = (teamId: string): string[] => rows<{ userId: string }>('SELECT "userId" FROM "teamMember" WHERE "teamId" = ? ORDER BY "userId"', teamId).map(({ userId }) => userId);
const members = (teamId: string): string => `/people/teams/${teamId}/members`;
const outcomes = (body: Json): [unknown, unknown][] => (body.results as Json[]).map(({ userId, outcome, code }) => [userId, code ?? outcome]);

/** The three doors of the permission, over REST and over MCP. */
async function everywhere(asking: Key, teamId: string, say: (door: string, answer: Said) => void): Promise<void> {
  const change = { add: [id.kim], confirm: true };
  say("GET organizations", await doors.rest(asking, "GET", "/people/organizations"));
  say("POST team", await doors.rest(asking, "POST", "/people/teams", { name: "Sneaky", confirm: true }));
  say("PATCH members", await doors.rest(asking, "PATCH", members(teamId), change));
  say("organizations_list", await doors.tool(asking, "organizations_list", {}));
  say("team_create", await doors.tool(asking, "team_create", { name: "Sneaky", confirm: true }));
  say("team_members_change", await doors.tool(asking, "team_members_change", { teamId, ...change }));
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  const admin = await api.signIn(LIVE_ADMIN);
  boss = admin.who;
  id.boss = admin.id;
  doors = keyDoors(api, boss);
  await doors.ok(boss, "PUT", "/account/settings", { organization: true, teams: true, teamSharing: true, workflowsEnabled: true });
  await doors.ok(boss, "PUT", "/fleet/settings", { mcpUserTokens: true });
  for (const name of ["mate", "kim", "lee", "stranger"] as const) {
    const made = await api.signIn(`${name}@example.com`);
    id[name] = made.id;
    if (name === "mate") mate = made.who;
  }
  acme = String((await auth(boss, "/organization/create", { name: "Acme", slug: "acme" })).id);
  side = String((await auth(boss, "/organization/create", { name: "Side", slug: "side" })).id);
  mates = String((await auth(mate, "/organization/create", { name: "Mates", slug: "mates" })).id);
  for (const userId of [id.mate, id.kim, id.lee]) await doors.ok(boss, "POST", "/account/org-member", { organizationId: acme, userId, role: "member" });
  await doors.ok(mate, "POST", "/account/org-member", { organizationId: mates, userId: id.boss, role: "member" });
  sideTeam = await newTeam(boss, side, "Side team");
  matesTeam = await newTeam(mate, mates, "Mates team");
  // Their machines are their own, not the organization's they made last.
  await auth(mate, "/organization/set-active", { organizationId: null });
  key = await keyIn(acme);
  await doors.give(key, "teams:manage");
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("a key with teams:manage", () => {
  it("[TC-PDMCP-503] makes a team, puts people in and takes them out over REST and MCP, with a result for each", async () => {
    const unsaid = await doors.rest(key, "POST", "/people/teams", { name: "Blue" });
    expect([unsaid.status, unsaid.code]).toEqual([400, "TEAM_CONFIRMATION_REQUIRED"]);
    expect(unsaid.text).toContain('"plan":{"organization":{"id":');
    expect(rows('SELECT "id" FROM "team" WHERE "name" = ?', "Blue")).toEqual([]);

    const made = await doors.rest(key, "POST", "/people/teams", { name: "Blue", confirm: true });
    expect(made.status).toBe(201);
    const blue = String((made.body.team as Json).id);
    expect(made.body).toEqual({ team: { id: blue, name: "Blue" } });
    expect(inTeam(blue)).toEqual([]);

    const byRest = await doors.rest(key, "PATCH", members(blue), { add: [id.mate, id.kim], confirm: true });
    expect(byRest.body).toEqual({ team: { id: blue, name: "Blue" }, results: [{ userId: id.mate, name: "mate", outcome: "added" }, { userId: id.kim, name: "kim", outcome: "added" }] });

    const args = { teamId: blue, add: [id.kim, id.lee], remove: [id.mate] };
    const plan = await doors.tool(key, "team_members_change", args);
    expect(plan.body).toMatchObject({ pdmux: "dry-run", retryWith: { ...args, confirm: true } });
    expect(inTeam(blue)).toEqual([id.mate, id.kim].sort());
    const byTool = await doors.tool(key, "team_members_change", plan.body.retryWith as Json);
    expect(outcomes(byTool.body.result as Json)).toEqual([[id.mate, "removed"], [id.kim, "already-in-team"], [id.lee, "added"]]);
    expect(inTeam(blue)).toEqual([id.kim, id.lee].sort());

    const listed = ((await doors.rest(key, "GET", "/people/organizations")).body.organizations as Json[])[0]!;
    expect((listed.teams as Json[]).find((team) => team.id === blue)).toEqual({ id: blue, name: "Blue", members: [id.kim, id.lee].sort().map((userId) => ({ userId, manager: false })), membersTotal: 2 });

    // Each change says who, with which key, and by which permission; making the team as Better Auth records it, and with the permission.
    const signed = { apiKey: { id: key.id, name: key.name }, permission: { name: "teams:manage" } };
    expect(doors.audits("team.member_remove").at(-1)).toMatchObject({ teamId: blue, ...signed });
    expect(doors.audits("team.member_add").at(-1)).toMatchObject({ teamId: blue, ...signed });
    expect(doors.audits("key.permission.used").at(-1)).toMatchObject({ did: "team.create", organizationId: acme, ...signed });
    expect(doors.audits("team.create").at(-1)).toMatchObject({ apiKey: signed.apiKey });
    expect(doors.audits("mcp.tool.team_members_change").map(({ confirmed }) => confirmed)).toEqual([false, true]);
  }, 60_000);

  it("[TC-PDMCP-504] is refused without it, with another one, after its end and by a lower key, and told which is missing", async () => {
    const blue = await newTeam(boss, acme, "Refusing");
    const plain = await keyIn(acme);
    const refused = async (when: string, asking: Key): Promise<void> => {
      await everywhere(asking, blue, (door, answer) => expect([when, door, answer.code, answer.text.includes(NEEDS)]).toEqual([when, door, "API_KEY_FORBIDDEN", true]));
    };
    await refused("none", plain);
    await doors.give(plain, "teams:share");
    await refused("another", plain);
    const held = await doors.give(plain, "teams:manage");
    expect((await doors.rest(plain, "GET", "/people/organizations")).status).toBe(200);
    doors.runOut(held.id);
    await refused("ran out", plain);

    const writer = await keyIn(acme, "write");
    expect((await api.ask(boss, "POST", "/account/api-key-permissions", { keyId: writer.id, permissions: ["teams:manage"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect((await doors.tool(writer, "organizations_list", {})).text).toMatch(/not found/);
    // A signed-in person has the web app.
    expect((await api.ask(boss, "GET", "/people/organizations")).code).toBe("API_KEY_REQUIRED");
    expect(inTeam(blue)).toEqual([]);
  }, 60_000);

  it("[TC-PDMCP-504] works in the organization it was made in only; another one's team is not there", async () => {
    const loose = await keyIn(null);
    await doors.give(loose, "teams:manage");
    const answers: Record<string, Said> = {};
    await everywhere(loose, sideTeam, (door, answer) => { answers[door] = answer; });
    for (const door of ["POST team", "PATCH members", "team_create", "team_members_change"]) {
      expect([door, answers[door]!.code?.split("(")[0], answers[door]!.text.includes("made in their organization")]).toEqual([door, "API_KEY_FORBIDDEN", true]);
    }
    expect(answers["POST team"]!.code).toBe("API_KEY_FORBIDDEN(organization)");

    // The boss owns Side too, and is in Mates: neither is the key's.
    for (const teamId of [sideTeam, matesTeam, "no-such-team"]) {
      for (const confirm of [undefined, true]) {
        const byRest = await doors.rest(key, "PATCH", members(teamId), { add: [id.kim], ...(confirm ? { confirm } : {}) });
        expect([teamId, byRest.status, byRest.code, (byRest.body.error as Json).message, "details" in (byRest.body.error as Json)]).toEqual([teamId, 404, "TEAM_NOT_FOUND", "Team not found", false]);
        expect([teamId, (await doors.tool(key, "team_members_change", { teamId, add: [id.kim], ...(confirm ? { confirm } : {}) })).code]).toEqual([teamId, "TEAM_NOT_FOUND"]);
      }
    }
    expect((await doors.rest(key, "POST", "/people/teams", { name: "x", organizationId: side, confirm: true })).code).toBe("VALIDATION_ERROR");
    expect([inTeam(sideTeam), inTeam(matesTeam)]).toEqual([[], []]);
  }, 60_000);

  it("[TC-PDMCP-505] is refused when its person's role in the organization is too low, a server administrator's too", async () => {
    const guest = await keyIn(mates);
    await doors.give(guest, "teams:manage");
    const answers: Record<string, unknown> = {};
    await everywhere(guest, matesTeam, (door, answer) => { answers[door] = answer.code; });
    expect(answers).toEqual({
      "GET organizations": null, "organizations_list": null,
      "POST team": "TEAM_FORBIDDEN", "PATCH members": "TEAM_FORBIDDEN", "team_create": "TEAM_FORBIDDEN", "team_members_change": "TEAM_FORBIDDEN",
    });
    // Managing this one team is not enough either.
    await join(mates, matesTeam, id.boss, mate);
    await doors.ok(mate, "PUT", "/account/team-manager", { teamId: matesTeam, userId: id.boss, manager: true });
    expect((await doors.rest(guest, "PATCH", members(matesTeam), { remove: [id.mate], confirm: true })).code).toBe("TEAM_FORBIDDEN");
    // Nor does a member see who was invited.
    await auth(mate, "/organization/invite-member", { email: "secret@example.com", role: "member", organizationId: mates });
    const listed = await doors.rest(guest, "GET", "/people/organizations");
    expect(listed.body).toMatchObject({ organizations: [{ id: mates, myRoles: ["member"], mayManageTeams: false, waitingInvitations: [] }] });
    expect(listed.text).not.toContain("secret@example.com");
  }, 60_000);

  it("[TC-PDMCP-506] does not put in somebody outside the organization, and answers as for nobody", async () => {
    const team = await newTeam(boss, acme, "Closed");
    const NOBODY = "0".repeat(32);
    const ask = async (userId: string): Promise<string[]> => {
      const byRest = await doors.rest(key, "PATCH", members(team), { add: [userId], confirm: true });
      const gone = await doors.rest(key, "PATCH", members(team), { remove: [userId], confirm: true });
      const plan = await doors.rest(key, "PATCH", members(team), { add: [userId], remove: [] });
      const byTool = await doors.tool(key, "team_members_change", { teamId: team, add: [userId], confirm: true });
      const toolPlan = await doors.tool(key, "team_members_change", { teamId: team, add: [userId] });
      return [byRest, gone, plan, byTool, toolPlan].map(({ status, text }) => `${status} ${text.replaceAll(userId, "ID").replace(/"timestamp":"[^"]+"/, "")}`);
    };
    const stranger = await ask(id.stranger);
    expect(stranger).toEqual(await ask(NOBODY));
    expect(stranger[0]).toContain('"name":null,"outcome":"refused","code":"TEAM_MEMBER_NOT_IN_ORGANIZATION"');
    expect(inTeam(team)).toEqual([]);
  }, 60_000);

  it("[TC-PDMCP-507] neither takes out a team's manager nor makes one", async () => {
    const team = await newTeam(boss, acme, "Managed");
    for (const userId of [id.kim, id.lee]) await join(acme, team, userId);
    await doors.ok(boss, "PUT", "/account/team-manager", { teamId: team, userId: id.kim, manager: true });
    const { body } = await doors.rest(key, "PATCH", members(team), { remove: [id.kim, id.lee], confirm: true });
    expect(outcomes(body)).toEqual([[id.kim, "TEAM_MANAGER_PERSON_ONLY"], [id.lee, "removed"]]);
    expect(inTeam(team)).toEqual([id.kim]);
    for (const extra of [{ manager: true }, { managers: [id.lee] }, { role: "manager" }]) {
      expect([extra, (await doors.rest(key, "PATCH", members(team), { add: [id.lee], confirm: true, ...extra })).code]).toEqual([extra, "VALIDATION_ERROR"]);
    }
    expect((await doors.rest(key, "PATCH", members(team), { add: [{ userId: id.lee, manager: true }], confirm: true })).code).toBe("VALIDATION_ERROR");
    // The person's own ways stay closed to the key.
    for (const [method, path, asked] of [
      ["PUT", "/account/team-manager", { teamId: team, userId: id.lee, manager: true }], ["POST", "/account/team-member", { organizationId: acme, teamId: team, userId: id.lee }],
      ["POST", "/account/org-member", { organizationId: acme, userId: id.stranger, role: "member" }],
      ["POST", "/api/auth/organization/create-team", { name: "direct", organizationId: acme }], ["POST", "/api/auth/organization/add-team-member", { teamId: team, userId: id.lee }],
    ] as const) expect([path, (await doors.rest(key, method, path, asked)).status]).toEqual([path, 403]);
    expect(rows('SELECT "teamMemberId" FROM "team_manager" g JOIN "teamMember" m ON m."id" = g."teamMemberId" WHERE m."teamId" = ?', team)).toHaveLength(1);
  }, 60_000);

  it("[TC-PDMCP-508] makes one team of a name, however often and at whichever door it is asked", async () => {
    const asked = await Promise.all([
      ...[1, 2, 3].map(() => doors.rest(key, "POST", "/people/teams", { name: "Once", confirm: true })),
      ...[1, 2].map(() => doors.tool(key, "team_create", { name: "once", confirm: true })),
    ]);
    expect(asked.map(({ code }) => code ?? "made").sort()).toEqual(["TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "made"]);
    expect(rows('SELECT "id" FROM "team" WHERE lower("name") = ?', "once")).toHaveLength(1);
    expect((await doors.tool(key, "team_create", { name: "Once" })).code).toBe("TEAM_NAME_TAKEN");
    // Another organization's team of that name is not said to be there.
    expect((await doors.tool(key, "team_create", { name: "Side team" })).body.pdmux).toBe("dry-run");
  }, 60_000);

  it("[TC-PDMCP-509] says before it is done how many shares open and end and whether they allow typing, and neither whose nor their names", async () => {
    const team = await newTeam(boss, acme, "Sharing");
    for (const userId of [id.mate, id.boss]) await join(acme, team, userId);
    const host = String((await doors.ok(mate, "POST", "/hosts", { label: HOST })).id);
    const second = String((await doors.ok(mate, "POST", "/hosts", { label: `${HOST} 2` })).id);
    const moved = String((await doors.ok(boss, "POST", "/hosts", { label: "boss box" })).id);
    await doors.ok(mate, "POST", "/shares", { resourceType: "host", hostId: host, teamId: team, level: "operate", confirmOperate: true });
    await doors.ok(mate, "POST", "/shares", { resourceType: "host", hostId: second, teamId: team, level: "view" });
    await doors.ok(boss, "POST", "/shares", { resourceType: "host", hostId: moved, teamId: team, level: "view" });

    const planOf = async (body: Json): Promise<Json> => {
      const { body: said } = await doors.rest(key, "PATCH", members(team), body);
      return ((said.error as Json).details as { plan: Json }).plan;
    };
    const none = { hosts: 0, sessions: 0, workflows: 0, typing: 0, running: 0 };
    expect(await planOf({ add: [id.kim] })).toMatchObject({ opens: { ...none, hosts: 3, typing: 1 }, ends: none, sharingOn: true });
    expect(await planOf({ add: [id.kim], remove: [id.mate] })).toMatchObject({ opens: { ...none, hosts: 1 }, ends: { ...none, hosts: 2, typing: 1 } });
    // Nobody joins, so nothing opens.
    expect(await planOf({ add: [id.mate, id.stranger] })).toMatchObject({ opens: none, ends: none });

    const plan = await doors.tool(key, "team_members_change", { teamId: team, add: [id.kim], remove: [id.mate] });
    expect(plan.text).toContain("opens to those who join: 1 host (typing is allowed on none)");
    expect(plan.text).toContain("ends for all of it: 2 hosts (typing, which is a shell on the machine, is allowed on 1)");
    expect(plan.body.reversible).toBe(false);
    const adding = await doors.tool(key, "team_members_change", { teamId: team, add: [id.kim] });
    expect(adding.text).toContain("opens to those who join: 3 hosts (typing, which is a shell on the machine, is allowed on 1)");
    for (const secret of [HOST, host, second, id.mate, "mate@example.com", "boss box"]) expect([secret, adding.text.includes(secret)]).toEqual([secret, false]);

    // Leaving ends what the mate shared, and coming back does not bring it back: the counts are of what is live.
    await doors.rest(key, "PATCH", members(team), { remove: [id.mate], confirm: true });
    await doors.rest(key, "PATCH", members(team), { add: [id.mate], confirm: true });
    expect(await planOf({ add: [id.kim] })).toMatchObject({ opens: { ...none, hosts: 1 } });
    // A share whose end nobody recorded opens nothing, so it is not counted: of a membership that is over, or of a host that moved.
    const recorded = rows<{ owner: string; home: string }>('SELECT "ownerTeamMemberId" AS "owner", "homeScope" AS "home" FROM resource_shares WHERE "hostId" = ?', moved)[0]!;
    for (const [column, value, back] of [["ownerTeamMemberId", null, recorded.owner], ["homeScope", "personal:somebody", recorded.home]] as const) {
      write(`UPDATE resource_shares SET "${column}" = ? WHERE "hostId" = ?`, value, moved);
      expect([column, await planOf({ add: [id.kim] })]).toMatchObject([column, { opens: none }]);
      write(`UPDATE resource_shares SET "${column}" = ? WHERE "hostId" = ?`, back, moved);
    }
    expect(await planOf({ add: [id.kim] })).toMatchObject({ opens: { ...none, hosts: 1 } });
    // A session share counts while the host's latest report lists the session, as the access decision has it.
    const session = "0b8f4c1e-7d2a-4f4e-9a51-3c6d2b9e8f10";
    const report = (listed: string[]): void => write('UPDATE "hosts" SET "lastHeartbeat" = ? WHERE "id" = ?', JSON.stringify({ sessions: listed.map((sessionId) => ({ sessionId, name: "work" })) }), moved);
    write('UPDATE resource_shares SET "resourceType" = \'session\', "sessionKey" = ? WHERE "hostId" = ?', session, moved);
    for (const [listed, sessions] of [[[session], 1], [["another"], 0], [[], 0]] as const) {
      report([...listed]);
      expect([listed, await planOf({ add: [id.kim] })]).toMatchObject([listed, { opens: { ...none, sessions } }]);
    }
    write('UPDATE resource_shares SET "resourceType" = \'host\', "sessionKey" = NULL WHERE "hostId" = ?', moved);
    await doors.ok(boss, "PUT", "/account/settings", { teamSharing: false });
    try {
      await Bun.sleep(3_100); // the switch is read again every 3 seconds
      expect(await planOf({ add: [id.kim] })).toMatchObject({ sharingOn: false });
    } finally { await doors.ok(boss, "PUT", "/account/settings", { teamSharing: true }); }
  }, 60_000);

  it("[TC-PDMCP-503] answers a database failure at either door with none of the database's words", async () => {
    write(`CREATE TRIGGER refuse_team BEFORE INSERT ON "team" BEGIN SELECT RAISE(ABORT, 'words-of-the-database'); END`);
    try {
      for (const said of [
        await doors.rest(key, "POST", "/people/teams", { name: "Unmade", confirm: true }),
        await doors.tool(key, "team_create", { name: "Unmade", confirm: true }),
      ]) {
        expect(said.code?.split("(")[0]).toBe("INTERNAL_ERROR");
        expect(said.text).not.toContain("words-of-the-database");
      }
    } finally { write("DROP TRIGGER refuse_team"); }
    expect(rows('SELECT "id" FROM "team" WHERE "name" = ?', "Unmade")).toEqual([]);
  }, 60_000);

  it("[TC-PDMCP-510] opens no login session and answers with no cookie and no token", async () => {
    const sessions = (): number => rows('SELECT "id" FROM "session"').length;
    const before = sessions();
    const response = await fetch(`http://127.0.0.1:${api.port}/people/teams`, { method: "POST", headers: { "content-type": "application/json", ...key.who }, body: JSON.stringify({ name: "Quiet", confirm: true }) });
    const text = await response.text();
    expect([response.status, response.headers.getSetCookie()]).toEqual([201, []]);
    expect(Object.keys((JSON.parse(text) as { team: Json }).team)).toEqual(["id", "name"]);
    const byTool = await doors.tool(key, "team_create", { name: "Quiet too", confirm: true });
    expect(byTool.body.result).toMatchObject({ team: { name: "Quiet too" } });
    expect(`${text}${byTool.text}`).not.toMatch(/token|cookie|session|podokit_|pk_/i);
    expect(sessions()).toBe(before);
    // Better Auth's own record of it names the person and the address, as for a request of theirs.
    const [row] = rows<{ actorId: string; ip: string | null }>("SELECT \"actorId\", \"ip\" FROM audit_logs WHERE action = 'team.create' ORDER BY \"createdAt\" DESC LIMIT 1");
    expect(row).toEqual({ actorId: id.boss, ip: "127.0.0.1" });
  }, 60_000);

  it("[TC-PDMCP-511] lists the key's own organization only, and the waiting invitations without what they are accepted with", async () => {
    await auth(boss, "/organization/invite-member", { email: "new@example.com", role: "member", organizationId: acme });
    const [invitation] = rows<{ id: string }>('SELECT "id" FROM "invitation" WHERE "email" = ?', "new@example.com");
    const byRest = await doors.rest(key, "GET", "/people/organizations");
    const byTool = await doors.tool(key, "organizations_list", {});
    expect(byTool.body).toEqual(byRest.body);
    const [own, ...others] = byRest.body.organizations as Json[];
    expect(others).toEqual([]);
    expect(own).toMatchObject({ id: acme, name: "Acme", myRoles: ["owner"], keyWorksHere: true, mayManageTeams: true, peopleTotal: 4 });
    expect((own!.people as Json[]).find(({ userId }) => userId === id.kim)).toEqual({ userId: id.kim, name: "kim", email: "kim@example.com", roles: ["member"] });
    expect(own!.waitingInvitations).toEqual([{ email: "new@example.com", roles: ["member"], expiresAt: expect.any(String) }]);
    for (const said of [byRest.text, byTool.text]) {
      for (const secret of [invitation!.id, side, mates, "Side", "Mates", "stranger"]) expect([secret, said.includes(secret)]).toEqual([secret, false]);
      expect(said).not.toMatch(/invitationId|accept-invitation/i);
    }
    await auth(boss, "/organization/cancel-invitation", { invitationId: invitation!.id });
    expect(((await doors.rest(key, "GET", "/people/organizations")).body.organizations as Json[])[0]!.waitingInvitations).toEqual([]);

    // Made outside an organization: which ones there are, and nobody in them.
    const loose = await keyIn(null);
    await doors.give(loose, "teams:manage");
    expect((await doors.rest(loose, "GET", "/people/organizations")).body).toEqual({ organizations: [
      { id: acme, name: "Acme", myRoles: ["owner"], keyWorksHere: false }, { id: mates, name: "Mates", myRoles: ["member"], keyWorksHere: false }, { id: side, name: "Side", myRoles: ["owner"], keyWorksHere: false },
    ] });
  }, 60_000);

  it("[TC-PDMCP-512] does not put its own person into a team, and may take them out", async () => {
    const team = await newTeam(boss, acme, "Not mine");
    for (const ask of [
      async () => (await doors.rest(key, "PATCH", members(team), { add: [id.boss, id.kim], confirm: true })).body,
      async () => (await doors.tool(key, "team_members_change", { teamId: team, add: [id.boss], confirm: true })).body.result as Json,
    ]) expect(outcomes(await ask())[0]).toEqual([id.boss, "TEAM_SELF_PERSON_ONLY"]);
    expect((await doors.tool(key, "team_members_change", { teamId: team, add: [id.boss] })).text).toContain("is this key's own person");
    expect(inTeam(team)).toEqual([id.kim]);
    await join(acme, team, id.boss);
    expect(outcomes((await doors.rest(key, "PATCH", members(team), { remove: [id.boss], confirm: true })).body)).toEqual([[id.boss, "removed"]]);
    expect(doors.audits("team.member_leave").at(-1)).toMatchObject({ teamId: team, apiKey: { id: key.id } });
  }, 60_000);

  it("[TC-PDMCP-503] is not there while teams are switched off", async () => {
    await doors.ok(boss, "PUT", "/account/settings", { teams: false });
    try {
      expect((await doors.rest(key, "POST", "/people/teams", { name: "Off", confirm: true })).code).toBe("TEAMS_DISABLED");
      expect((await doors.tool(key, "team_members_change", { teamId: sideTeam, add: [id.kim], confirm: true })).code).toBe("TEAMS_DISABLED");
      expect((await doors.rest(key, "GET", "/people/organizations")).body).toMatchObject({ organizations: [{ teamsOn: false, mayManageTeams: false, teams: [], teamsTotal: 0, peopleTotal: 4 }] });
    } finally { await doors.ok(boss, "PUT", "/account/settings", { teams: true }); }
  }, 60_000);
});
