import type { APIRequestContext, APIResponse } from "@playwright/test";
import { ADMIN } from "../helpers/accounts";
import { expect, test } from "../helpers/disposable-users";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";

type Playwright = { request: { newContext: (options: object) => Promise<APIRequestContext> } };
type TeamView = {
  id: string;
  organizationId: string;
  member: boolean;
  manager: boolean;
  canManageMembers: boolean;
  canManageManagers: boolean;
};
type Member = { userId: string; manager: boolean };

const ROLES = ["orgManager", "teamManager", "teamManager2", "teamMember", "orgMember", "outsider"] as const;
type Role = (typeof ROLES)[number];

async function signedIn(playwright: Playwright, email: string, password = PASSWORD): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const res = await ctx.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ctx;
}

async function ok(response: Promise<APIResponse>): Promise<unknown> {
  const res = await response;
  expect(res.ok(), `${res.url()}: ${await res.text()}`).toBeTruthy();
  return res.status() === 204 ? null : res.json();
}

/** The status of an answer, with the error code of a refusal. */
async function answer(response: Promise<APIResponse>): Promise<number | string> {
  const res = await response;
  if (res.ok()) return res.status();
  return `${res.status()} ${((await res.json()) as { error?: { code?: string } }).error?.code}`;
}

// Toggles the server-wide teams setting, so it runs alone.
test("a team manager manages the members of their own team only", { tag: "@exclusive" }, async ({ playwright, disposableUsers }) => {
  test.slow();
  const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
  const caps = (await ok(admin.get("/api/account/capabilities"))) as { organization?: boolean; teams?: boolean };
  test.skip(!caps.organization, "organizations not enabled");

  const stamp = Date.now();
  const ids = {} as Record<Role, string>;
  const as = {} as Record<Role, APIRequestContext>;
  const email = (role: Role): string => `team-${role.toLowerCase()}-${stamp}@example.com`;
  const setTeams = async (teams: boolean): Promise<void> => {
    await ok(admin.put("/api/account/settings", { data: { teams } }));
    await expect.poll(async () => (await admin.get("/api/account/teams")).status(), { timeout: 8000 }).toBe(teams ? 200 : 404);
  };
  let organizationId: string | undefined;

  try {
    for (const role of ROLES) {
      ids[role] = await disposableUsers.create({ email: email(role), name: role, password: PASSWORD });
      as[role] = await signedIn(playwright, email(role));
    }
    await setTeams(true);
    organizationId = ((await ok(admin.post("/api/auth/organization/create", {
      data: { name: `Team managers ${stamp}`, slug: `team-managers-${stamp}` },
    }))) as { id: string }).id;
    for (const role of ROLES.filter((name) => name !== "outsider")) {
      await ok(admin.post("/api/account/org-member", {
        data: { organizationId, userId: ids[role], role: role === "orgManager" ? "manager" : "member" },
      }));
    }
    const createTeam = async (name: string): Promise<string> =>
      ((await ok(admin.post("/api/auth/organization/create-team", { data: { name, organizationId } }))) as { id: string }).id;
    const teamId = await createTeam("Design");
    const otherTeamId = await createTeam("Finance");

    const add = (caller: APIRequestContext, role: Role, team = teamId): Promise<APIResponse> =>
      caller.post("/api/account/team-member", { data: { teamId: team, userId: ids[role] } });
    const remove = (caller: APIRequestContext, role: Role, team = teamId): Promise<APIResponse> =>
      caller.delete(`/api/account/team-member?teamId=${team}&userId=${ids[role]}`);
    const appoint = (caller: APIRequestContext, role: Role, manager = true, team = teamId): Promise<APIResponse> =>
      caller.put("/api/account/team-manager", { data: { teamId: team, userId: ids[role], manager } });
    const members = async (caller: APIRequestContext, team = teamId): Promise<Record<string, boolean>> => {
      const rows = (await ok(caller.get(`/api/account/team-members?organizationId=${organizationId}&teamId=${team}`))) as Member[];
      expect(new Set(rows.map((row) => row.userId)).size, "one row per person").toBe(rows.length);
      return Object.fromEntries(rows.map((row) => [ROLES.find((role) => ids[role] === row.userId) ?? row.userId, row.manager]));
    };
    const teamsOf = async (caller: APIRequestContext): Promise<Array<Omit<TeamView, "organizationId">>> =>
      ((await ok(caller.get("/api/account/teams"))) as TeamView[])
        .filter((team) => team.organizationId === organizationId)
        .map(({ id, member, manager, canManageMembers, canManageManagers }) => ({ id, member, manager, canManageMembers, canManageManagers }));

    // An organization manager adds people and chooses managers.
    for (const role of ["teamManager", "teamManager2", "teamMember"] as const) expect(await answer(add(as.orgManager, role))).toBe(201);
    for (const role of ["teamManager", "teamManager2"] as const) expect(await answer(appoint(as.orgManager, role))).toBe(200);
    expect(await answer(appoint(admin, "orgMember")), "only someone in the team can manage it").toBe("404 TEAM_MEMBER_NOT_FOUND");
    expect(await answer(add(admin, "outsider"))).toBe("400 TEAM_MEMBER_NOT_IN_ORGANIZATION");
    expect(await members(as.teamMember)).toEqual({ teamManager: true, teamManager2: true, teamMember: false });

    // What each person sees, and may do.
    const own = { member: true, canManageManagers: false };
    expect(await teamsOf(as.teamManager)).toEqual([{ id: teamId, manager: true, canManageMembers: true, ...own }]);
    expect(await teamsOf(as.teamMember)).toEqual([{ id: teamId, manager: false, canManageMembers: false, ...own }]);
    expect(await teamsOf(as.orgMember)).toEqual([]);
    expect(await teamsOf(as.outsider)).toEqual([]);
    const every = { member: false, manager: false, canManageMembers: true, canManageManagers: true };
    expect((await teamsOf(as.orgManager)).sort((a, b) => a.id.localeCompare(b.id)))
      .toEqual([teamId, otherTeamId].sort((a, b) => a.localeCompare(b)).map((id) => ({ id, ...every })));

    // A team manager adds and removes members of this team, and nothing more.
    const candidates = `/api/account/team-candidates?teamId=${teamId}`;
    expect(((await ok(as.teamManager.get(`${candidates}&search=orgmember`))) as Array<{ userId: string }>).map((row) => row.userId))
      .toEqual([ids.orgMember]);
    expect(await Promise.all([1, 2, 3].map(() => answer(add(as.teamManager, "orgMember")))), "adding twice changes nothing")
      .toEqual([201, 201, 201]);
    expect(await members(as.teamManager)).toMatchObject({ orgMember: false });
    expect(await answer(remove(as.teamManager, "orgMember"))).toBe(204);
    expect(await answer(add(as.teamManager, "outsider"))).toBe("400 TEAM_MEMBER_NOT_IN_ORGANIZATION");
    expect(await answer(remove(as.teamManager, "teamManager2"))).toBe("403 TEAM_FORBIDDEN");
    expect(await answer(appoint(as.teamManager, "teamMember"))).toBe("403 TEAM_FORBIDDEN");
    expect(await answer(appoint(as.teamManager, "teamManager2", false))).toBe("403 TEAM_FORBIDDEN");
    expect(await answer(add(as.teamManager, "orgMember", otherTeamId))).toBe("403 TEAM_FORBIDDEN");
    const organization = (path: string, data: object): Promise<number> =>
      as.teamManager.post(`/api/auth/organization/${path}`, { data }).then((res) => res.status());
    expect(await organization("invite-member", { email: `new-${stamp}@example.com`, role: "member", organizationId })).toBe(403);
    expect(await organization("create-team", { name: "Mine", organizationId })).toBe(403);
    expect(await organization("update-team", { teamId, data: { name: "Mine", organizationId } })).toBe(403);
    expect(await organization("remove-team", { teamId, organizationId })).toBe(403);
    expect(await answer(as.teamManager.post("/api/account/org-member", { data: { organizationId, userId: ids.outsider, role: "member" } })))
      .toBe("403 ORGANIZATION_FORBIDDEN");

    // Members change nothing but their own membership; others learn nothing.
    for (const [role, refused] of [
      ["teamMember", "403 TEAM_FORBIDDEN"],
      ["orgMember", "403 TEAM_FORBIDDEN"],
      ["outsider", "404 TEAM_NOT_FOUND"],
    ] as const) {
      expect(await answer(add(as[role], "orgMember")), `${role} adds`).toBe(refused);
      expect(await answer(remove(as[role], "teamManager")), `${role} removes`).toBe(refused);
      expect(await answer(appoint(as[role], role)), `${role} appoints`).toBe(refused);
      expect(await answer(as[role].get(candidates)), `${role} searches`).toBe(refused);
    }
    expect((await as.outsider.get(`/api/account/team-members?organizationId=${organizationId}&teamId=${teamId}`)).ok()).toBe(false);
    expect(await members(admin)).toEqual({ teamManager: true, teamManager2: true, teamMember: false });

    // Leaving ends the role for good: coming back is as an ordinary member.
    expect(await answer(remove(as.teamMember, "teamMember"))).toBe(204);
    expect(await answer(remove(as.teamManager, "teamManager"))).toBe(204);
    expect(await answer(add(as.teamManager, "teamMember"))).toBe("403 TEAM_FORBIDDEN");
    expect(await answer(add(as.teamManager2, "teamManager"))).toBe(201);
    expect(await members(admin)).toEqual({ teamManager2: true, teamManager: false });
    expect(await answer(add(as.teamManager, "teamMember"))).toBe("403 TEAM_FORBIDDEN");

    // So does leaving the organization, which takes the person out of its teams.
    await ok(admin.post("/api/auth/organization/remove-member", { data: { memberIdOrEmail: email("teamManager2"), organizationId } }));
    expect(await teamsOf(as.teamManager2)).toEqual([]);
    expect(await answer(add(as.teamManager2, "teamMember"))).toBe("404 TEAM_NOT_FOUND");
    await ok(admin.post("/api/account/org-member", { data: { organizationId, userId: ids.teamManager2, role: "member" } }));
    expect(await answer(add(admin, "teamManager2"))).toBe(201);
    expect(await members(admin)).toEqual({ teamManager2: false, teamManager: false });

    // Dismissing takes the right away at once.
    expect(await answer(appoint(admin, "teamManager"))).toBe(200);
    expect(await answer(add(as.teamManager, "teamMember"))).toBe(201);
    expect(await answer(appoint(admin, "teamManager", false))).toBe(200);
    expect(await answer(remove(as.teamManager, "teamMember"))).toBe("403 TEAM_FORBIDDEN");

    // The audit log names every change once, with its actor.
    const log = await admin.get(`/api/audit-logs?${new URLSearchParams({ target: email("teamManager"), order: "asc", limit: "100" })}`);
    if (log.ok()) {
      const entries = ((await log.json()) as Array<{ action: string; actorEmail: string; metadata: Record<string, unknown> | null }>)
        .filter((entry) => entry.metadata?.organizationId === organizationId);
      expect(entries.map((entry) => [entry.action, entry.actorEmail])).toEqual([
        ["organization.member_add", ADMIN.email],
        ["team.member_add", email("orgManager")],
        ["team.manager_add", email("orgManager")],
        ["team.member_leave", email("teamManager")],
        ["team.member_add", email("teamManager2")],
        ["team.manager_add", ADMIN.email],
        ["team.manager_remove", ADMIN.email],
      ]);
      expect(entries[1]?.metadata).toMatchObject({ teamId, team: "Design", organization: `Team managers ${stamp}` });
    }

    // Turning teams off closes every route.
    await setTeams(false);
    for (const response of [
      as.orgManager.get("/api/account/teams"),
      as.orgManager.get(candidates),
      as.orgManager.get(`/api/account/team-members?organizationId=${organizationId}&teamId=${teamId}`),
      add(as.orgManager, "orgMember"),
      remove(as.orgManager, "teamMember"),
      appoint(as.orgManager, "teamMember"),
    ]) expect(await answer(response)).toBe("404 TEAMS_DISABLED");
  } finally {
    if (organizationId) await admin.post("/api/auth/organization/delete", { data: { organizationId } });
    await admin.put("/api/account/settings", { data: { teams: caps.teams === true } });
    await Promise.all([admin, ...Object.values(as)].map((ctx) => ctx.dispose()));
  }
});
