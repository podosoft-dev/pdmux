import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MemoryEventBus, type EventBus } from "@podosoft/podokit-runtime";
import { createMembershipChanges, createMemberships, type MembershipChange, type Memberships } from "./memberships";
import { organizationMembership } from "./organization-hooks";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";

describe("MEMBERSHIPS", () => {
  let app: OrganizationTestAuth;
  let memberships: Memberships;
  let seen: MembershipChange[];
  let owner: TestUser;
  let member: TestUser;
  let organizationId: string;

  beforeEach(async () => {
    const changes = createMembershipChanges();
    app = await startOrganizationAuth((sql) => {
      const { organizationHooks, plugin } = organizationMembership({ database: () => sql, changed: changes.publish });
      return { organizationHooks, plugins: [plugin] };
    });
    memberships = createMemberships(app.sql, changes);
    seen = [];
    memberships.onChange((change) => void seen.push(change));
    owner = await app.user("owner");
    member = await app.user("member");
    organizationId = await app.organization(owner, "acme");
  });

  afterEach(async () => {
    await app.close();
  });

  /** The changes since the last call. */
  const heard = (): MembershipChange[] => seen.splice(0);

  test("answers from the current memberships", async () => {
    const teamId = await app.team(owner, organizationId, "Design");
    expect(await memberships.organizationRoles(owner.id, organizationId)).toEqual(["owner"]);
    expect(await memberships.organizationRoles(member.id, organizationId)).toBeNull();
    expect(await memberships.organizationRoles(member.id, "missing")).toBeNull();
    expect(await memberships.teams(member.id)).toEqual([]);

    await app.addMember(organizationId, member, "manager");
    const headers = owner.sessions[0]!;
    await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(await memberships.organizationRoles(member.id, organizationId)).toEqual(["manager"]);
    expect(await memberships.teams(member.id)).toEqual([{ teamId, name: "Design", organizationId, manager: false }]);

    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers });
    expect(await memberships.organizationRoles(member.id, organizationId)).toBeNull();
    expect(await memberships.teams(member.id)).toEqual([]);
  });

  test("does not count a team row without a membership in its organization", async () => {
    const teamId = await app.team(owner, organizationId, "Design");
    await app.sql`INSERT INTO "teamMember" ("id", "teamId", "userId", "membershipKey")
      VALUES ('left-over', ${teamId}, ${member.id}, 'left-over')`;
    expect(await memberships.teams(member.id)).toEqual([]);
  });

  test("reports every change once", async () => {
    const headers = owner.sessions[0]!;
    expect(heard()).toEqual([{ kind: "member-added", organizationId, userId: owner.id }]);

    await app.addMember(organizationId, member);
    expect(heard()).toEqual([{ kind: "member-added", organizationId, userId: member.id }]);

    const [row] = await app.sql<Array<{ id: string }>>`SELECT "id" FROM "member" WHERE "userId" = ${member.id}`;
    await app.auth.api.updateMemberRole({ body: { memberId: row!.id, role: "admin", organizationId }, headers });
    expect(heard()).toEqual([{ kind: "member-role-changed", organizationId, userId: member.id }]);
    await app.auth.api.updateMemberRole({ body: { memberId: row!.id, role: "admin", organizationId }, headers });
    expect(heard()).toEqual([]);

    const teamId = await app.team(owner, organizationId, "Design");
    expect(heard()).toEqual([]);
    await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(heard()).toEqual([{ kind: "team-member-added", organizationId, teamId, userId: member.id }]);
    await app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(heard()).toEqual([]);
    await app.auth.api.removeTeamMember({ body: { teamId, userId: member.id, organizationId }, headers });
    expect(heard()).toEqual([{ kind: "team-member-removed", organizationId, teamId, userId: member.id }]);

    await app.auth.api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers });
    expect(heard()).toEqual([{ kind: "member-removed", organizationId, userId: member.id }]);

    const invitation = await app.auth.api.createInvitation({
      body: { email: member.email, role: "member", organizationId, teamId },
      headers,
    });
    expect(heard()).toEqual([]);
    await app.auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: member.sessions[0]! });
    expect(heard()).toEqual([
      { kind: "member-added", organizationId, userId: member.id },
      { kind: "team-member-added", organizationId, teamId, userId: member.id },
    ]);

    await app.auth.api.leaveOrganization({ body: { organizationId }, headers: member.sessions[0]! });
    expect(heard()).toEqual([{ kind: "member-removed", organizationId, userId: member.id }]);

    await app.auth.api.removeTeam({ body: { teamId, organizationId }, headers });
    expect(heard()).toEqual([{ kind: "team-deleted", organizationId, teamId }]);
    await app.auth.api.deleteOrganization({ body: { organizationId }, headers });
    expect(heard()).toEqual([{ kind: "organization-deleted", organizationId }]);
  });

  test("reports nothing for a refused request", async () => {
    heard();
    const headers = member.sessions[0]!;
    await expect(app.auth.api.leaveOrganization({ body: { organizationId }, headers })).rejects.toThrow();
    await expect(
      app.auth.api.removeMember({ body: { memberIdOrEmail: owner.email, organizationId }, headers }),
    ).rejects.toThrow();
    expect(heard()).toEqual([]);
  });
});

describe("membership changes between processes", () => {
  const change: MembershipChange = { kind: "team-member-removed", organizationId: "org-1", teamId: "team-1", userId: "user-1" };
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

  test("reach the listeners of both replicas once", async () => {
    const bus = new MemoryEventBus();
    const [here, there] = [createMembershipChanges(), createMembershipChanges()];
    const seen: string[] = [];
    here.subscribe((value) => void seen.push(`here ${JSON.stringify(value)}`));
    there.subscribe((value) => void seen.push(`there ${JSON.stringify(value)}`));
    await here.listen(bus);
    await there.listen(bus);
    here.publish(change);
    await settle();
    expect(seen).toEqual([`here ${JSON.stringify(change)}`, `there ${JSON.stringify(change)}`]);
    await bus.close();
  });

  test("ignore messages that are not changes", async () => {
    const bus = new MemoryEventBus();
    const changes = createMembershipChanges();
    const seen: MembershipChange[] = [];
    changes.subscribe((value) => void seen.push(value));
    await changes.listen(bus);
    for (const message of [null, "text", {}, { change: null }, { change: { kind: "other", organizationId: "org-1" } }, { change: { kind: "member-added" } }]) {
      await bus.publish("memberships.changed", message);
    }
    await bus.publish("memberships.changed", { origin: "x", change: { ...change, extra: true, userId: 7 } });
    await settle();
    expect(seen).toEqual([{ kind: "team-member-removed", organizationId: "org-1", teamId: "team-1" }]);
    await bus.close();
  });

  test("survive a failing listener and a failing bus, and end with the subscription", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const changes = createMembershipChanges();
      const seen: string[] = [];
      changes.subscribe(() => {
        throw new Error("listener threw");
      });
      changes.subscribe(async () => {
        throw new Error("listener rejected");
      });
      const stop = changes.subscribe(() => void seen.push("stopped"));
      changes.subscribe(() => void seen.push("kept"));
      const broken = {
        subscribe: async () => () => undefined,
        publish: async () => {
          throw new Error("bus down");
        },
      } as unknown as EventBus;
      await changes.listen(broken);
      stop();
      changes.publish(change);
      await settle();
      expect(seen).toEqual(["kept"]);
      const messages = logged.mock.calls.flat().join(" ");
      for (const message of ["listener threw", "listener rejected", "bus down"]) expect(messages).toContain(message);
    } finally {
      logged.mockRestore();
    }
  });
});
