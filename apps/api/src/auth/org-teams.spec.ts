import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import type { AuditRecord } from "@podosoft/podokit-runtime";
import { Elysia } from "elysia";
import { membershipAudit } from "./membership-audit";
import { createMembershipChanges, createMemberships, type MembershipChange, type Memberships } from "./memberships";
import { assertTeamsEnabled, betterAuthTeamStore, TEAMS_DISABLED, TeamService } from "./org-teams";
import { organizationMembership } from "./organization-hooks";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";
import { teamRoutes } from "./team-routes";

describe("the teams setting", () => {
  test("answers 404 unless both organizations and teams are on", () => {
    for (const flags of [
      { organization: false, teams: false },
      { organization: true, teams: false },
      { organization: false, teams: true },
    ]) {
      expect(() => assertTeamsEnabled(flags)).toThrow(expect.objectContaining({ code: TEAMS_DISABLED, statusCode: 404 }));
    }
    expect(() => assertTeamsEnabled({ organization: true, teams: true })).not.toThrow();
  });
});

const NAMES = ["owner", "admin", "orgManager", "teamManager", "otherManager", "member", "target", "idle", "outsider"] as const;
type Name = (typeof NAMES)[number];

describe("teams", () => {
  let app: OrganizationTestAuth;
  let teams: TeamService;
  let memberships: Memberships;
  let people: Record<Name, TestUser>;
  let organizationId: string;
  let teamId: string;
  let otherTeamId: string;
  let seen: MembershipChange[];

  beforeEach(async () => {
    const changes = createMembershipChanges();
    app = await startOrganizationAuth((sql) => {
      const { organizationHooks, plugin } = organizationMembership({ database: () => sql, changed: changes.publish });
      return { organizationHooks, plugins: [plugin] };
    });
    teams = new TeamService({
      sql: app.sql,
      store: () => betterAuthTeamStore(app.auth),
      changed: changes.publish,
    });
    memberships = createMemberships(app.sql, changes);
    people = {} as Record<Name, TestUser>;
    for (const name of NAMES) people[name] = await app.user(name.toLowerCase());
    organizationId = await app.organization(people.owner, "acme");
    await app.addMember(organizationId, people.admin, "admin");
    await app.addMember(organizationId, people.orgManager, "manager");
    for (const name of ["teamManager", "otherManager", "member", "target", "idle"] as const) {
      await app.addMember(organizationId, people[name]);
    }
    teamId = await app.team(people.owner, organizationId, "Design");
    otherTeamId = await app.team(people.owner, organizationId, "Support");
    for (const name of ["teamManager", "member", "target"] as const) await teams.add(people.owner.id, at(name));
    await teams.add(people.owner.id, at("otherManager", otherTeamId));
    await teams.setManager(people.owner.id, at("teamManager"), true);
    await teams.setManager(people.owner.id, at("otherManager", otherTeamId), true);
    seen = [];
    memberships.onChange((change) => void seen.push(change));
  });

  afterEach(async () => {
    await app.close();
  });

  function at(name: Name, id = teamId): { teamId: string; userId: string } {
    return { teamId: id, userId: people[name].id };
  }

  async function outcome(action: Promise<unknown>): Promise<string> {
    try {
      await action;
      return "ok";
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      return error.code;
    }
  }

  async function memberNames(id = teamId): Promise<string[]> {
    const rows = await teams.members(people.owner.id, organizationId, id);
    return rows.map((row) => `${row.name}${row.manager ? "*" : ""}`).sort();
  }

  const ORGANIZATION = ["owner", "admin", "orgManager"] as const;
  const REFUSED: ReadonlyArray<[Name, string]> = [
    ["otherManager", "TEAM_FORBIDDEN"],
    ["member", "TEAM_FORBIDDEN"],
    ["idle", "TEAM_FORBIDDEN"],
    ["outsider", "TEAM_NOT_FOUND"],
  ];

  test("only those who manage the team add organization members to it", async () => {
    for (const caller of [...ORGANIZATION, "teamManager"] as const) {
      expect(await outcome(teams.add(people[caller].id, at("idle")))).toBe("ok");
      expect(await memberNames()).toContain("idle");
      await teams.remove(people.owner.id, at("idle"));
    }
    for (const [caller, code] of REFUSED) {
      expect(await outcome(teams.add(people[caller].id, at("idle")))).toBe(code);
      expect(await outcome(teams.candidates(people[caller].id, teamId, ""))).toBe(code);
    }
    expect(await outcome(teams.add(people.idle.id, at("idle")))).toBe("TEAM_FORBIDDEN");
    expect(await outcome(teams.add(people.teamManager.id, at("outsider")))).toBe("TEAM_MEMBER_NOT_IN_ORGANIZATION");
    expect(await outcome(teams.add(people.owner.id, at("idle", "missing")))).toBe("TEAM_NOT_FOUND");
    expect(await memberNames()).toEqual(["member", "target", "teammanager*"]);
  });

  test("a team manager removes ordinary members of their own team only", async () => {
    for (const caller of [...ORGANIZATION, "teamManager"] as const) {
      expect(await outcome(teams.remove(people[caller].id, at("target")))).toBe("ok");
      expect(await memberNames()).not.toContain("target");
      await teams.add(people.owner.id, at("target"));
    }
    for (const [caller, code] of REFUSED) {
      expect(await outcome(teams.remove(people[caller].id, at("target")))).toBe(code);
    }
    expect(await outcome(teams.remove(people.teamManager.id, at("otherManager", otherTeamId)))).toBe("TEAM_FORBIDDEN");
    expect(await outcome(teams.remove(people.teamManager.id, at("idle")))).toBe("TEAM_MEMBER_NOT_FOUND");

    await teams.setManager(people.owner.id, at("target"), true);
    expect(await outcome(teams.remove(people.teamManager.id, at("target")))).toBe("TEAM_FORBIDDEN");
    expect(await outcome(teams.remove(people.orgManager.id, at("target")))).toBe("ok");
  });

  test("only organization roles choose managers, from the people in the team", async () => {
    for (const caller of ORGANIZATION) {
      expect(await outcome(teams.setManager(people[caller].id, at("target"), true))).toBe("ok");
      expect(await memberNames()).toContain("target*");
      expect(await outcome(teams.setManager(people[caller].id, at("target"), false))).toBe("ok");
      expect(await memberNames()).toContain("target");
    }
    for (const [caller, code] of [["teamManager", "TEAM_FORBIDDEN"], ...REFUSED] as const) {
      expect(await outcome(teams.setManager(people[caller].id, at("target"), true))).toBe(code);
      expect(await outcome(teams.setManager(people[caller].id, at("teamManager"), false))).toBe(code);
    }
    expect(await outcome(teams.setManager(people.owner.id, at("idle"), true))).toBe("TEAM_MEMBER_NOT_FOUND");
    expect(await memberNames()).toEqual(["member", "target", "teammanager*"]);
  });

  test("anyone in a team may leave it", async () => {
    expect(await outcome(teams.remove(people.member.id, at("member")))).toBe("ok");
    expect(await outcome(teams.remove(people.teamManager.id, at("teamManager")))).toBe("ok");
    expect(await memberNames()).toEqual(["target"]);
    expect(await outcome(teams.remove(people.member.id, at("member")))).toBe("TEAM_MEMBER_NOT_FOUND");
    expect(await outcome(teams.remove(people.outsider.id, at("outsider")))).toBe("TEAM_NOT_FOUND");
  });

  test("someone who comes back is an ordinary member", async () => {
    await teams.remove(people.teamManager.id, at("teamManager"));
    await teams.add(people.owner.id, at("teamManager"));
    expect(await memberNames()).toContain("teammanager");
    expect(await memberships.canManageTeam(people.teamManager.id, teamId)).toBe(false);

    // Also when Better Auth removes them, on SQLite without foreign keys.
    await teams.setManager(people.owner.id, at("teamManager"), true);
    const headers = people.owner.sessions[0]!;
    await app.auth.api.removeMember({ body: { memberIdOrEmail: people.teamManager.email, organizationId }, headers });
    expect(await outcome(teams.add(people.teamManager.id, at("idle")))).toBe("TEAM_NOT_FOUND");
    await app.addMember(organizationId, people.teamManager);
    expect(await outcome(teams.add(people.teamManager.id, at("idle")))).toBe("TEAM_FORBIDDEN");
    await teams.add(people.owner.id, at("teamManager"));
    expect(await memberNames()).toContain("teammanager");
    expect(await outcome(teams.add(people.teamManager.id, at("idle")))).toBe("TEAM_FORBIDDEN");
  });

  test("a manager row without a membership in the organization gives nothing", async () => {
    await app.sql`DELETE FROM "member" WHERE "userId" = ${people.teamManager.id}`;
    expect(await outcome(teams.add(people.teamManager.id, at("idle")))).toBe("TEAM_NOT_FOUND");
    expect(await teams.list(people.teamManager.id)).toEqual([]);
    expect(await memberships.teams(people.teamManager.id)).toEqual([]);
    expect(await memberships.canManageTeam(people.teamManager.id, teamId)).toBe(false);
    expect(await memberNames()).toEqual(["member", "target"]);
  });

  test("reports each change once and nothing for a request that changed nothing", async () => {
    const change = (kind: MembershipChange["kind"], name: Name): MembershipChange =>
      ({ kind, organizationId, teamId, userId: people[name].id });
    await teams.add(people.owner.id, at("target"));
    await teams.setManager(people.owner.id, at("teamManager"), true);
    await teams.setManager(people.owner.id, at("target"), false);
    await outcome(teams.add(people.member.id, at("idle")));
    expect(seen).toEqual([]);

    await teams.add(people.teamManager.id, at("idle"));
    await teams.setManager(people.owner.id, at("idle"), true);
    await teams.setManager(people.owner.id, at("idle"), false);
    await teams.remove(people.idle.id, at("idle"));
    expect(seen).toEqual([
      change("team-member-added", "idle"),
      change("team-manager-changed", "idle"),
      change("team-manager-changed", "idle"),
      change("team-member-removed", "idle"),
    ]);
  });

  test("keeps one membership and the right count when the same person is added at once", async () => {
    await Promise.all([1, 2, 3].map(() => teams.add(people.owner.id, at("idle"))));
    const rows = await app.sql`SELECT "id" FROM "teamMember" WHERE "teamId" = ${teamId} AND "userId" = ${people.idle.id}`;
    expect(rows).toHaveLength(1);
    const [team] = await app.sql<Array<{ memberCount: number }>>`SELECT "memberCount" FROM "team" WHERE "id" = ${teamId}`;
    expect(team?.memberCount).toBe(4);
  });

  test("leaving a team clears it from the person's sessions", async () => {
    const headers = people.member.sessions[0]!;
    await app.auth.api.setActiveOrganization({ body: { organizationId }, headers });
    await app.auth.api.setActiveTeam({ body: { teamId }, headers });
    await teams.remove(people.teamManager.id, at("member"));
    expect(await app.sessions(people.member)).toEqual([
      { userId: people.member.id, activeOrganizationId: organizationId, activeTeamId: null },
    ]);
  });

  test("lists a person's teams with what they may do", async () => {
    const summary = async (name: Name): Promise<string[]> =>
      (await teams.list(people[name].id)).map((team) =>
        [
          team.name,
          team.memberCount,
          team.member && "member",
          team.manager && "manager",
          team.canManageMembers && "members",
          team.canManageManagers && "managers",
        ].filter(Boolean).join(" "));
    expect(await summary("owner")).toEqual(["Design 3 members managers", "Support 1 members managers"]);
    expect(await summary("teamManager")).toEqual(["Design 3 member manager members"]);
    expect(await summary("member")).toEqual(["Design 3 member"]);
    expect(await summary("idle")).toEqual([]);
    expect(await summary("outsider")).toEqual([]);
    expect((await teams.list(people.member.id))[0]).toMatchObject({ id: teamId, organizationId, organizationName: "acme" });
    expect(await memberships.teams(people.teamManager.id)).toEqual([
      { teamId, name: "Design", organizationId, manager: true },
    ]);
    expect(await memberships.canManageTeam(people.orgManager.id, otherTeamId)).toBe(true);
    expect(await memberships.canManageTeam(people.teamManager.id, otherTeamId)).toBe(false);
  });

  test("shows a team's members to its organization only", async () => {
    expect((await teams.members(people.idle.id, organizationId, teamId)).map((row) => row.email)).toEqual([
      "member@example.com",
      "target@example.com",
      "teammanager@example.com",
    ]);
    expect(await outcome(teams.members(people.outsider.id, organizationId, teamId))).toBe("TEAM_NOT_FOUND");
    expect(await outcome(teams.members(people.owner.id, "missing", teamId))).toBe("TEAM_NOT_FOUND");
  });

  test("finds people to add by part of their name or email", async () => {
    const found = async (search: string): Promise<string[]> =>
      (await teams.candidates(people.teamManager.id, teamId, search)).map((row) => row.name);
    expect(await found("")).toEqual(["admin", "idle", "orgmanager", "othermanager", "owner"]);
    expect(await found(" IDLE@ ")).toEqual(["idle"]);
    expect(await found("%")).toEqual([]);
    expect(await found("_dle")).toEqual([]);
    expect(await found("\\")).toEqual([]);
  });

  test("keeps no team membership of someone who leaves the organization while being added", async () => {
    const racing = new TeamService({
      sql: app.sql,
      store: async () => {
        await app.auth.api.removeMember({
          body: { memberIdOrEmail: people.idle.email, organizationId },
          headers: people.owner.sessions[0]!,
        });
        return betterAuthTeamStore(app.auth);
      },
      changed: () => {
        throw new Error("nothing changed");
      },
    });

    await expect(racing.add(people.owner.id, at("idle"))).rejects.toMatchObject({ code: "TEAM_MEMBER_NOT_IN_ORGANIZATION", statusCode: 400 });

    expect(await app.sql`SELECT "id" FROM "teamMember" WHERE "userId" = ${people.idle.id}`).toHaveLength(0);
  });

  test("answers a request that lost a race for the same person like one that came later", async () => {
    const losing = new TeamService({
      sql: app.sql,
      store: async () => ({
        ...(await betterAuthTeamStore(app.auth)),
        // What PostgreSQL does to the second of two transactions that add the same person.
        findOrCreateTeamMember: async (member) => {
          await (await betterAuthTeamStore(app.auth)).findOrCreateTeamMember(member);
          throw new Error("current transaction is aborted");
        },
      }),
      changed: () => {
        throw new Error("nothing changed");
      },
    });
    expect(await losing.add(people.owner.id, at("idle"))).toMatchObject({ changed: false, member: { userId: people.idle.id } });

    const failing = new TeamService({
      sql: app.sql,
      store: async () => ({
        ...(await betterAuthTeamStore(app.auth)),
        findOrCreateTeamMember: async () => {
          throw new Error("no database");
        },
      }),
      changed: () => undefined,
    });
    await expect(failing.add(people.owner.id, at("otherManager"))).rejects.toThrow("no database");
  });

  test("serves the routes, audits their changes, and answers 404 while teams are off", async () => {
    let enabled = true;
    const recorded: AuditRecord[] = [];
    const recorder = { record: async (entry: AuditRecord) => void recorded.push(entry), recordLater: () => undefined };
    const api = new Elysia()
      .onError(({ error, set }) => {
        if (!(error instanceof AppException)) return undefined;
        set.status = error.statusCode;
        return { code: error.code };
      })
      .use(teamRoutes({
        auth: {
          requireSession: async (request) => {
            const id = request.headers.get("x-test-user");
            if (!id) throw new AppException("AUTH_REQUIRED", "Authentication is required", 401);
            const key = request.headers.get("x-test-key-organization");
            return {
              user: { id, name: "Caller", email: "caller@example.com" },
              session: {},
              ...(key === null ? {} : {
                apiKey: { keyId: "key", name: null, userId: id, tier: "write", scopes: [], organizationId: key || null },
              }),
            };
          },
        },
        assertEnabled: async () => assertTeamsEnabled({ organization: true, teams: enabled }),
        teams,
        audit: membershipAudit(() => recorder),
      }));
    const send = async (
      caller: Name | null,
      method: string,
      path: string,
      body?: unknown,
      keyOrganization?: string,
    ): Promise<[number, unknown]> => {
      const response = await api.handle(new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(caller ? { "x-test-user": people[caller].id } : {}),
          ...(keyOrganization === undefined ? {} : { "x-test-key-organization": keyOrganization }),
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const content = await response.text();
      return [response.status, content ? JSON.parse(content) : null];
    };
    const requests: Array<[string, string, unknown?]> = [
      ["GET", "/account/teams"],
      ["GET", `/account/team-members?organizationId=${organizationId}&teamId=${teamId}`],
      ["GET", `/account/team-candidates?teamId=${teamId}&search=idle`],
      ["POST", "/account/team-member", at("idle")],
      ["PUT", "/account/team-manager", { ...at("idle"), manager: true }],
      ["DELETE", `/account/team-member?${new URLSearchParams(at("idle"))}`],
    ];
    const statuses: number[] = [];
    for (const [method, path, body] of requests) {
      expect(await send(null, method, path, body)).toEqual([401, { code: "AUTH_REQUIRED" }]);
      statuses.push((await send("owner", method, path, body))[0]);
    }
    expect(statuses).toEqual([200, 200, 200, 201, 200, 204]);
    expect(recorded.map((entry) => entry.action)).toEqual(["team.member_add", "team.manager_add", "team.member_remove"]);
    expect(recorded[0]).toEqual({
      action: "team.member_add",
      actorId: people.owner.id,
      actorName: "Caller",
      actorEmail: "caller@example.com",
      targetType: "user",
      targetId: people.idle.id,
      targetLabel: "idle@example.com",
      ip: null,
      metadata: { teamId, team: "Design", organizationId, organization: "acme" },
    });

    // An API key made in another organization of the same person reaches no team here.
    const [list, ...perTeam] = requests;
    expect(await send("owner", list![0], list![1], undefined, "elsewhere")).toEqual([200, []]);
    for (const [method, path, body] of perTeam) {
      expect(await send("owner", method, path, body, "elsewhere")).toEqual([403, { code: "API_KEY_FORBIDDEN" }]);
    }
    for (const keyOrganization of [organizationId, ""]) {
      const [status, teamsOfKey] = await send("owner", list![0], list![1], undefined, keyOrganization);
      expect([status, (teamsOfKey as unknown[]).length > 0]).toEqual([200, true]);
      expect((await send("owner", "GET", perTeam[0]![1], undefined, keyOrganization))[0]).toBe(200);
    }

    // Nothing for a refused request, or one that changed nothing.
    recorded.length = 0;
    await send("member", "POST", "/account/team-member", at("idle"));
    await send("owner", "POST", "/account/team-member", at("member"));
    await send("owner", "PUT", "/account/team-manager", { ...at("member"), manager: false });
    expect(recorded).toEqual([]);
    await send("member", "DELETE", `/account/team-member?${new URLSearchParams(at("member"))}`);
    await send("owner", "PUT", "/account/team-manager", { ...at("teamManager"), manager: false });
    expect(recorded.map((entry) => entry.action)).toEqual(["team.member_leave", "team.manager_remove"]);
    enabled = false;
    for (const [method, path, body] of requests) {
      expect(await send("owner", method, path, body)).toEqual([404, { code: "TEAMS_DISABLED" }]);
    }
  });
});
