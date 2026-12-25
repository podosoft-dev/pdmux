import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { User } from "better-auth";
import type { AuditEntry } from "../audit/audit-events";
import { apiKeyPermissions, type ApiKeyRecord } from "../auth/api-key-policy";
import { actAsPerson } from "../auth/key-acting";
import { keyBoundaryPlugin } from "../auth/key-boundary";
import { betterAuthTeamStore, TeamService } from "../auth/org-teams";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "../auth/organization-test-auth";
import { AppException } from "../common/app-exception";
import { KeyedMutex } from "../desktop/keyed-mutex";
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import { KEY_TEAM_LIMIT, KeyTeamsService, type KeyCaller, type KeyTeamsDependencies, type TeamPersonResult } from "./key-teams.service";

/** What changes between two people of one call, and between two calls at once. The doors are in `key-teams.live.spec.ts`. */

let app: OrganizationTestAuth;
let owner: TestUser;
let people: TestUser[];
let organizationId: string;
let teamId: string;
let teams: TeamService;
let rows: AuditEntry[];
/** Runs before each check of the permission, which is before each write. */
let asked: (time: number) => Promise<void> | void;
let checks: number;
/** The key as the server has it now; null once it is deleted. */
let record: ApiKeyRecord | null;

const HELD = { id: "giving", name: "teams:manage" as const, expiresAt: new Date(Date.now() + 60_000) };
const refused = (): AppException => new AppException("API_KEY_FORBIDDEN", "no", 403, { permission: "teams:manage" });

function service(more: Partial<KeyTeamsDependencies> = {}): KeyTeamsService {
  const turns = new KeyedMutex();
  return new KeyTeamsService({
    sql: app.sql, teams,
    flags: async () => ({ organization: true, teams: true }),
    sharingOn: async () => true,
    permissions: () => ({ require: async () => { checks += 1; await asked(checks); return HELD; } }) as unknown as Pick<KeyPermissionsService, "require" | "requireOne">,
    userOf: async (userId) => ({ id: userId, name: "Owner", email: owner.email }) as User,
    keys: { keysOn: async () => true, find: async () => record },
    createTeam: (person, body) => actAsPerson("/organization/create-team", person, (headers) => app.auth.api.createTeam({ body, headers })),
    exclusively: (_organizationId, work) => turns.run(["team"], work),
    audit: async (entry) => { rows.push(entry); },
    ...more,
  });
}

const caller = (): KeyCaller => ({ key: { keyId: "k1", name: "deploy", userId: owner.id, tier: "admin" }, organizationId, clientAddress: "192.0.2.7" });
const said = (results: TeamPersonResult[]): string[] => results.map(({ outcome, code }) => (code ? `${outcome} ${code}` : outcome));
const ids = (...which: number[]): string[] => which.map((index) => people[index]!.id);
const inTeam = async (): Promise<string[]> => (await teams.members(owner.id, organizationId, teamId)).map(({ userId }) => userId).sort();
async function code(work: Promise<unknown>): Promise<string> {
  try { await work; return "ok"; } catch (error) { return error instanceof AppException ? error.code : String(error); }
}

beforeEach(async () => {
  app = await startOrganizationAuth(() => ({ plugins: [keyBoundaryPlugin()] }));
  teams = new TeamService({ sql: app.sql, store: () => betterAuthTeamStore(app.auth), changed: () => undefined });
  rows = [];
  checks = 0;
  record = { id: "k1", name: "deploy", referenceId: "", enabled: true, expiresAt: null, permissions: apiKeyPermissions("admin", []) };
  asked = () => undefined;
  owner = await app.user("owner");
  record!.referenceId = owner.id;
  organizationId = await app.organization(owner, "acme");
  people = [];
  for (const name of ["p0", "p1", "p2", "p3"]) {
    const person = await app.user(name);
    await app.addMember(organizationId, person);
    people.push(person);
  }
  teamId = await app.team(owner, organizationId, "Blue");
});
afterEach(async () => { await app.close(); });

describe("changing the people of a team, one by one", () => {
  it("[TC-PDMCP-503] goes on after a failure, and says what became of each person", async () => {
    await teams.add(owner.id, { teamId, userId: people[3]!.id });
    const failing: KeyTeamsDependencies["teams"] = {
      add: (by, person) => (person.userId === people[1]!.id ? Promise.reject(new Error("the database went away")) : teams.add(by, person)),
      remove: (by, person) => teams.remove(by, person),
    };
    const { results } = await service({ teams: failing }).change(caller(), teamId, { add: ids(0, 1, 2), remove: [...ids(3), "nobody"] });
    expect(results.map(({ userId }) => userId)).toEqual([...ids(3), "nobody", ...ids(0, 1, 2)]);
    expect(said(results)).toEqual(["removed", "not-in-team", "added", "failed INTERNAL_ERROR", "added"]);
    expect(await inTeam()).toEqual(ids(0, 2).sort());
    // One row for each thing done, with the person, the address, the key and the permission.
    expect(rows.map(({ action, targetId }) => [action, targetId])).toEqual([["team.member_remove", ids(3)[0]], ["team.member_add", ids(0)[0]], ["team.member_add", ids(2)[0]]]);
    for (const row of rows) {
      expect(row).toMatchObject({ actorId: owner.id, ip: "192.0.2.7", metadata: { teamId, organizationId, apiKey: { id: "k1", name: "deploy" }, permission: { id: "giving", name: "teams:manage" } } });
    }
  });

  it("[TC-PDMCP-503] asks for the permission again before each person, and stops with it", async () => {
    // Once for the call, once for each person: it is taken back before the second.
    asked = (time) => { if (time >= 3) throw refused(); };
    const { results } = await service().change(caller(), teamId, { add: ids(0, 1, 2) });
    expect(said(results)).toEqual(["added", "refused API_KEY_FORBIDDEN", "refused API_KEY_FORBIDDEN"]);
    expect(await inTeam()).toEqual(ids(0));
  });

  it("[TC-PDMCP-504] reads the key itself again before each person, and changes nobody more once it no longer works", async () => {
    const ends: [string, (key: ApiKeyRecord) => ApiKeyRecord | null][] = [
      ["deleted", () => null],
      ["expired", (key) => ({ ...key, expiresAt: new Date(Date.now() - 1_000) })],
      ["switched off", (key) => ({ ...key, enabled: false })],
    ];
    const usable = record!;
    for (const [index, [how, end]] of ends.entries()) {
      record = usable;
      checks = 0;
      // Once for the call, once for each person: it ends before the second.
      asked = (time) => { if (time === 3) record = end(usable); };
      const { results } = await service().change(caller(), teamId, { add: ids(index, 3) });
      expect([how, said(results)]).toEqual([how, ["added", "refused UNAUTHORIZED"]]);
      expect([how, await code(service().create(caller(), { name: how }))]).toEqual([how, "UNAUTHORIZED"]);
    }
    expect(await inTeam()).toEqual(ids(0, 1, 2).sort());
  });

  it("[TC-PDMCP-507] says it, to the caller and in the audit log, when somebody became manager just before being removed", async () => {
    await teams.add(owner.id, { teamId, userId: people[0]!.id });
    await teams.add(owner.id, { teamId, userId: people[1]!.id });
    const racing: KeyTeamsDependencies["teams"] = {
      add: (by, person) => teams.add(by, person),
      // Named after the key's check and before its removal.
      remove: async (by, person) => {
        if (person.userId === people[0]!.id) await teams.setManager(owner.id, person, true);
        return teams.remove(by, person);
      },
    };
    const { results } = await service({ teams: racing }).change(caller(), teamId, { remove: ids(0, 1) });
    expect(results).toEqual([
      { userId: ids(0)[0]!, name: "p0", outcome: "removed", manager: true },
      { userId: ids(1)[0]!, name: "p1", outcome: "removed" },
    ]);
    expect(rows.map(({ metadata }) => (metadata as { manager?: boolean }).manager)).toEqual([true, undefined]);
  });

  it("[TC-PDMCP-505] reads the role in the organization again before each person, and before a team is made", async () => {
    const second = people[3]!;
    await app.sql`UPDATE "member" SET "role" = 'owner' WHERE "userId" = ${second.id}`;
    // Managing this one team is what `TeamService` would still let through.
    await teams.add(owner.id, { teamId, userId: owner.id });
    await teams.setManager(owner.id, { teamId, userId: owner.id }, true);
    const demote = (): Promise<unknown> => app.sql`UPDATE "member" SET "role" = 'member' WHERE "userId" = ${owner.id}`;
    asked = async (time) => { if (time === 3) await demote(); };
    const { results } = await service().change(caller(), teamId, { add: ids(0, 1) });
    expect(said(results)).toEqual(["added", "refused TEAM_FORBIDDEN"]);
    expect(await inTeam()).toEqual([...ids(0), owner.id].sort());

    // Demoted while it waited for another key's team: the role is read in its turn.
    await app.sql`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ${owner.id}`;
    asked = () => undefined;
    const waiting = service({ exclusively: async (_organizationId, work) => { await demote(); return work(); } });
    expect(await code(waiting.create(caller(), { name: "Green" }))).toBe("TEAM_FORBIDDEN");
    expect(rows.filter(({ action }) => action === "key.permission.used")).toEqual([]);
  });

  it("[TC-PDMCP-503] answers clearly when a person changes the same people, or deletes the team, in the same moment", async () => {
    // A person adds the first, removes the second and takes the third out of the organization, each just before the key's write.
    await teams.add(owner.id, { teamId, userId: people[1]!.id });
    const racing: KeyTeamsDependencies["teams"] = {
      add: async (by, person) => {
        if (person.userId === people[0]!.id) await teams.add(owner.id, person);
        if (person.userId === people[2]!.id) await app.sql`DELETE FROM "member" WHERE "userId" = ${person.userId}`;
        return teams.add(by, person);
      },
      remove: async (by, person) => { await teams.remove(owner.id, person); return teams.remove(by, person); },
    };
    const { results } = await service({ teams: racing }).change(caller(), teamId, { add: ids(0, 2), remove: ids(1) });
    expect(said(results)).toEqual(["not-in-team", "already-in-team", "refused TEAM_MEMBER_NOT_IN_ORGANIZATION"]);
    // What a person did is not recorded as the key's.
    expect(rows).toEqual([]);

    asked = async (time) => { if (time === 6) await app.sql`DELETE FROM "team" WHERE "id" = ${teamId}`; };
    const gone = await service().change(caller(), teamId, { add: ids(3) });
    expect(said(gone.results)).toEqual(["refused TEAM_NOT_FOUND"]);
  });

  it("[TC-PDMCP-503] two calls for the same people at once change each of them once", async () => {
    const one = service();
    const both = await Promise.all([1, 2].map(() => one.change(caller(), teamId, { add: ids(0, 1, 2) })));
    const outcomes = both.flatMap(({ results }) => results);
    for (const userId of ids(0, 1, 2)) expect(outcomes.filter((result) => result.userId === userId).map(({ outcome }) => outcome).sort()).toEqual(["added", "already-in-team"]);
    expect(rows).toHaveLength(3);
  });

  it("[TC-PDMCP-503] takes 1 to 20 people, each once, and nothing it does not know", async () => {
    const some = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, index) => `x${from + index}`);
    const ask = (body: unknown): Promise<string> => code(service().change(caller(), teamId, body));
    for (const body of [{}, { add: [] }, { add: some(0, 21) }, { add: some(0, 11), remove: some(20, 30) }, { add: ["a"], remove: ["a"] }, { add: ["a"], manager: true }, { add: ["a"], role: "admin" }, { add: "a" }, null]) {
      expect([body, await ask(body)]).toEqual([body, "VALIDATION_ERROR"]);
    }
    const { results } = await service().change(caller(), teamId, { add: [...ids(0, 0), ...some(0, 19)] });
    expect(results).toHaveLength(20);
    expect(said(results).slice(0, 2)).toEqual(["added", "refused TEAM_MEMBER_NOT_IN_ORGANIZATION"]);
  });
});

describe("making a team", () => {
  it("[TC-PDMCP-508] makes one of five of the same name at once, however it is written", async () => {
    const teamsNow = service();
    const outcomes = await Promise.all(["Green", " green ", "GREEN", "Green", "Ｇreen"].map((name) => code(teamsNow.create(caller(), { name }))));
    expect(outcomes.sort()).toEqual(["TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "TEAM_NAME_TAKEN", "ok"]);
    expect(await app.sql`SELECT "id" FROM "team" WHERE lower("name") LIKE '%reen%'`).toHaveLength(1);
  });

  it("[TC-PDMCP-508] makes none beyond fifty, also for calls at once", async () => {
    for (let index = 1; index < KEY_TEAM_LIMIT - 1; index += 1) await app.auth.api.createTeam({ body: { name: `t${index}`, organizationId } });
    const teamsNow = service();
    const outcomes = await Promise.all(["a", "b", "c"].map((name) => code(teamsNow.create(caller(), { name }))));
    expect(outcomes.sort()).toEqual(["TEAM_LIMIT", "TEAM_LIMIT", "ok"]);
    expect(await code(teamsNow.createPlan(caller(), { name: "d" }))).toBe("TEAM_LIMIT");
    // A person still makes one.
    expect((await app.auth.api.createTeam({ body: { name: "by a person", organizationId }, headers: owner.sessions[0]! })).name).toBe("by a person");
  });

  it("[TC-PDMCP-508] counts a name in characters, and refuses an empty one and what the database cannot keep", async () => {
    expect((await service().create(caller(), { name: ` ${"🙂".repeat(100)} ` })).team.name).toBe("🙂".repeat(100));
    expect(await code(service().create(caller(), { name: "🙂".repeat(101) }))).toBe("VALIDATION_ERROR");
    expect(await code(service().create(caller(), { name: "  " }))).toBe("VALIDATION_ERROR");
    expect(await code(service().create(caller(), { name: "a\u0000b" }))).toBe("TEXT_NOT_STORABLE");
    expect(await code(service().create(caller(), { name: "ok", organizationId: "another" }))).toBe("VALIDATION_ERROR");
  });
});
