import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { QueryRunner } from "typeorm";
import { ClearStaleActiveOrganizations1797400000000 } from "../migrations/1797400000000-ClearStaleActiveOrganizations";
import { organizationMembership } from "./organization-hooks";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";

let app: OrganizationTestAuth;

afterEach(async () => {
  await app.close();
});

async function start(cleanup = true): Promise<void> {
  app = await startOrganizationAuth((sql) => {
    if (!cleanup) return {};
    const { organizationHooks, plugin } = organizationMembership({ database: () => sql, changed: () => undefined });
    return { organizationHooks, plugins: [plugin] };
  });
}

/** An owner, a member signed in on two devices in the organization and its team, and one of their sessions elsewhere. */
async function joined(): Promise<{ owner: TestUser; member: TestUser; organizationId: string; teamId: string; otherId: string }> {
  const owner = await app.user("owner");
  const member = await app.user("member", 3);
  const organizationId = await app.organization(owner, "acme");
  const otherId = await app.organization(owner, "other");
  const teamId = await app.team(owner, organizationId, "Design");
  await app.addMember(organizationId, member);
  await app.addMember(otherId, member);
  await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers: owner.sessions[0]! });
  for (const headers of member.sessions.slice(0, 2)) {
    await app.auth.api.setActiveOrganization({ body: { organizationId }, headers });
    await app.auth.api.setActiveTeam({ body: { teamId }, headers });
  }
  await app.auth.api.setActiveOrganization({ body: { organizationId: otherId }, headers: member.sessions[2]! });
  expect(await active(member)).toEqual([[organizationId, teamId], [organizationId, teamId], [otherId, null]]);
  return { owner, member, organizationId, teamId, otherId };
}

/** Each session's active organization and team, by device. */
async function active(user: TestUser): Promise<Array<[string | null, string | null]>> {
  const values: Array<[string | null, string | null]> = [];
  for (const headers of user.sessions) {
    const current = await app.auth.api.getSession({ headers });
    if (!current) throw new Error("expected a live session");
    values.push([current.session.activeOrganizationId ?? null, current.session.activeTeamId ?? null]);
  }
  return values;
}

describe("sessions after a membership ends", () => {
  test("Better Auth alone leaves the organization active on a removed member's sessions", async () => {
    await start(false);
    const { owner, member, organizationId } = await joined();
    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers: owner.sessions[0]! });
    expect((await active(member)).filter(([id]) => id === organizationId)).toHaveLength(2);
  });

  test("a removed member loses the organization and team on every device", async () => {
    await start();
    const { owner, member, organizationId, otherId } = await joined();
    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers: owner.sessions[0]! });
    expect(await active(member)).toEqual([[null, null], [null, null], [otherId, null]]);
    expect((await active(owner))[0]?.[0]).not.toBeNull();
  });

  test("leaving on one device ends it on the others", async () => {
    await start();
    const { member, organizationId, otherId } = await joined();
    await app.auth.api.leaveOrganization({ body: { organizationId }, headers: member.sessions[0]! });
    expect(await active(member)).toEqual([[null, null], [null, null], [otherId, null]]);
  });

  test("a refused request changes no session", async () => {
    await start();
    const { owner, member, organizationId } = await joined();
    const before = await active(member);
    await expect(
      app.auth.api.removeMember({ body: { memberIdOrEmail: owner.email, organizationId }, headers: member.sessions[0]! }),
    ).rejects.toThrow();
    await expect(app.auth.api.leaveOrganization({ body: { organizationId }, headers: owner.sessions[0]! })).rejects.toThrow();
    expect(await active(member)).toEqual(before);
  });

  test("a deleted organization ends for everyone", async () => {
    await start();
    const { owner, member, organizationId, otherId } = await joined();
    await app.auth.api.setActiveOrganization({ body: { organizationId }, headers: owner.sessions[0]! });
    await app.auth.api.deleteOrganization({ body: { organizationId }, headers: owner.sessions[0]! });
    expect(await active(member)).toEqual([[null, null], [null, null], [otherId, null]]);
    expect(await active(owner)).toEqual([[null, null]]);
  });

  test("leaving or deleting a team clears only the team", async () => {
    await start();
    const { owner, member, organizationId, teamId, otherId } = await joined();
    const headers = owner.sessions[0]!;
    await app.auth.api.removeTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(await active(member)).toEqual([[organizationId, null], [organizationId, null], [otherId, null]]);

    await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    await app.auth.api.setActiveTeam({ body: { teamId }, headers: member.sessions[0]! });
    await app.auth.api.removeTeam({ body: { teamId, organizationId }, headers });
    expect(await active(member)).toEqual([[organizationId, null], [organizationId, null], [otherId, null]]);
  });

  test("a removed member leaves every team of a large organization", async () => {
    await start();
    const { owner, member, organizationId } = await joined();
    // Better Auth looks at the first 100 teams only.
    for (let index = 0; index < 130; index += 1) {
      await app.sql`INSERT INTO "team" ("id", "name", "organizationId", "memberCount", "createdAt")
        VALUES (${`team-${index}`}, ${`Team ${index}`}, ${organizationId}, 1, ${new Date().toISOString()})`;
      await app.sql`INSERT INTO "teamMember" ("id", "teamId", "userId", "membershipKey")
        VALUES (${`seat-${index}`}, ${`team-${index}`}, ${member.id}, ${`key-${index}`})`;
    }
    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers: owner.sessions[0]! });
    expect(await app.sql`SELECT "id" FROM "teamMember" WHERE "userId" = ${member.id}`).toHaveLength(0);
  });

  test("someone removed while they are added to a team keeps no place in it", async () => {
    let remove: (() => Promise<unknown>) | undefined;
    app = await startOrganizationAuth((sql) => {
      const { organizationHooks, plugin } = organizationMembership({ database: () => sql, changed: () => undefined });
      const beforeAddTeamMember: typeof organizationHooks.beforeAddTeamMember = async (data) => {
        await organizationHooks.beforeAddTeamMember?.(data);
        await remove?.();
      };
      return { organizationHooks: { ...organizationHooks, beforeAddTeamMember }, plugins: [plugin] };
    });
    const { owner, member, organizationId, teamId } = await joined();
    const headers = owner.sessions[0]!;
    await app.auth.api.removeTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    remove = () => app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers });
    await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(await app.sql`SELECT "id" FROM "teamMember" WHERE "userId" = ${member.id}`).toHaveLength(0);
  });

  test("a failing cleanup is logged and does not fail the request", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      app = await startOrganizationAuth(() => {
        const { organizationHooks, plugin } = organizationMembership({
          database: () => {
            throw new Error("no database");
          },
          changed: () => undefined,
        });
        return { organizationHooks, plugins: [plugin] };
      });
      const { owner, member, organizationId } = await joined();
      await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers: owner.sessions[0]! });
      expect(logged.mock.calls.flat().join(" ")).toContain("no database");
    } finally {
      logged.mockRestore();
    }
  });
});

describe("ClearStaleActiveOrganizations", () => {
  const runner = (): QueryRunner => ({
    connection: { options: { type: "better-sqlite3" } },
    query: (query: string): Promise<unknown> => app.sql.unsafe(query),
  }) as unknown as QueryRunner;

  test("clears only the values without a membership", async () => {
    await start(false);
    const { owner, member, organizationId, teamId, otherId } = await joined();
    const stays = await app.user("stays");
    await app.addMember(organizationId, stays);
    await app.auth.api.addTeamMember({ body: { teamId, userId: stays.id, organizationId }, headers: owner.sessions[0]! });
    await app.auth.api.setActiveOrganization({ body: { organizationId }, headers: stays.sessions[0]! });
    await app.auth.api.setActiveTeam({ body: { teamId }, headers: stays.sessions[0]! });
    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers: owner.sessions[0]! });

    const migration = new ClearStaleActiveOrganizations1797400000000();
    await migration.up(runner());
    expect(await active(member)).toEqual([[null, null], [null, null], [otherId, null]]);
    expect(await active(stays)).toEqual([[organizationId, teamId]]);
    await migration.up(runner());
    await migration.down();
    expect(await active(stays)).toEqual([[organizationId, teamId]]);
  });

  test("names the command to run when the organization tables are missing", async () => {
    await start(false);
    await app.sql`DROP TABLE "teamMember"`;
    await expect(new ClearStaleActiveOrganizations1797400000000().up(runner())).rejects.toThrow("migrate:all");
  });
});
