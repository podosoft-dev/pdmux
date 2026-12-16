import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "../auth/organization-test-auth";
import { setAuditRecorder, type AuditEntry } from "./audit-events";
import { auditPlugin } from "./audit-hook";

describe("organization and team audit entries", () => {
  let app: OrganizationTestAuth;
  let entries: AuditEntry[];
  let enabled: boolean;
  let disconnect: () => void;
  let owner: TestUser;
  let member: TestUser;

  beforeEach(async () => {
    entries = [];
    enabled = true;
    disconnect = setAuditRecorder({
      record: async (entry) => void entries.push(entry),
      recordLater: () => undefined,
    });
    app = await startOrganizationAuth(() => ({ plugins: [auditPlugin({ enabled: async () => enabled })] }));
    owner = await app.user("owner");
    member = await app.user("member");
    entries.length = 0;
  });

  afterEach(async () => {
    disconnect();
    await app.close();
  });

  /** The entries since the last call, without the fields every entry here shares. */
  function recorded(actor: TestUser): unknown[] {
    return entries.splice(0).map(({ actorId, actorEmail, actorName: _name, ip: _ip, ...entry }) => {
      expect([actorId, actorEmail]).toEqual([actor.id, actor.email]);
      return entry;
    });
  }

  const person = (user: TestUser): Partial<AuditEntry> => ({ targetType: "user", targetId: user.id, targetLabel: user.email });

  test("name the actor, the target, the organization, and the team of every change once", async () => {
    const headers = owner.sessions[0]!;
    const own = member.sessions[0]!;
    const api = app.auth.api;

    const organizationId = await app.organization(owner, "acme");
    const acme = { organizationId, organization: "acme" };
    expect(recorded(owner)).toEqual([
      { action: "organization.create", targetType: "organization", targetId: organizationId, targetLabel: "acme", metadata: acme },
    ]);
    await api.updateOrganization({ body: { organizationId, data: { slug: "acme-2" } }, headers });
    expect(recorded(owner)).toEqual([
      { action: "organization.update", targetType: "organization", targetId: organizationId, targetLabel: "acme", metadata: acme },
    ]);

    const invite = async (): Promise<string> =>
      (await api.createInvitation({ body: { email: member.email, role: "member", organizationId }, headers })).id;
    const invitation = (action: string, id: string): unknown =>
      ({ action, targetType: "invitation", targetId: id, targetLabel: member.email, metadata: { ...acme, role: "member" } });
    const canceled = await invite();
    await api.cancelInvitation({ body: { invitationId: canceled }, headers });
    expect(recorded(owner)).toEqual([
      invitation("organization.invite", canceled),
      invitation("organization.invite_cancel", canceled),
    ]);
    const declined = await invite();
    expect(recorded(owner)).toHaveLength(1);
    await api.rejectInvitation({ body: { invitationId: declined }, headers: own });
    expect(recorded(member)).toEqual([invitation("organization.invite_reject", declined)]);
    const accepted = await invite();
    expect(recorded(owner)).toHaveLength(1);
    await api.acceptInvitation({ body: { invitationId: accepted }, headers: own });
    expect(recorded(member)).toEqual([invitation("organization.invite_accept", accepted)]);

    const [row] = await app.sql<Array<{ id: string }>>`SELECT "id" FROM "member" WHERE "userId" = ${member.id}`;
    const setRole = (role: "admin" | "member"): Promise<unknown> =>
      api.updateMemberRole({ body: { memberId: row!.id, role, organizationId }, headers });
    await setRole("admin");
    await setRole("admin");
    await setRole("member");
    expect(recorded(owner)).toEqual([
      { action: "organization.member_role_change", ...person(member), metadata: { ...acme, role: "admin", previousRole: "member" } },
      { action: "organization.member_role_change", ...person(member), metadata: { ...acme, role: "member", previousRole: "admin" } },
    ]);

    const teamId = await app.team(owner, organizationId, "Design");
    await api.updateTeam({ body: { teamId, data: { name: "Brand", organizationId } }, headers });
    const inTeam = { teamId, userId: member.id, organizationId };
    await api.addTeamMember({ body: inTeam, headers });
    await api.addTeamMember({ body: inTeam, headers });
    await api.removeTeamMember({ body: inTeam, headers });
    await api.removeTeam({ body: { teamId, organizationId }, headers });
    const team = (action: string, name: string): unknown =>
      ({ action, targetType: "team", targetId: teamId, targetLabel: name, metadata: { ...acme, teamId, team: name } });
    expect(recorded(owner)).toEqual([
      team("team.create", "Design"),
      team("team.update", "Brand"),
      { action: "team.member_add", ...person(member), metadata: { ...acme, teamId, team: "Brand" } },
      { action: "team.member_remove", ...person(member), metadata: { ...acme, teamId, team: "Brand" } },
      team("team.delete", "Brand"),
    ]);

    await api.leaveOrganization({ body: { organizationId }, headers: own });
    expect(recorded(member)).toEqual([
      { action: "organization.member_leave", ...person(member), metadata: { ...acme, role: "member" } },
    ]);
    await app.addMember(organizationId, member);
    await api.removeMember({ body: { memberIdOrEmail: member.email, organizationId }, headers });
    expect(recorded(owner)).toEqual([
      { action: "organization.member_remove", ...person(member), metadata: { ...acme, role: "member" } },
    ]);
    await api.deleteOrganization({ body: { organizationId }, headers });
    expect(recorded(owner)).toEqual([
      { action: "organization.delete", targetType: "organization", targetId: organizationId, targetLabel: "acme", metadata: acme },
    ]);
  });

  test("leave out refused requests and reads, and everything while the log is off", async () => {
    const headers = owner.sessions[0]!;
    const own = member.sessions[0]!;
    const organizationId = await app.organization(owner, "acme");
    await app.addMember(organizationId, member);
    const teamId = await app.team(owner, organizationId, "Design");
    entries.length = 0;

    const refused: Array<Promise<unknown>> = [
      app.auth.api.deleteOrganization({ body: { organizationId }, headers: own }),
      app.auth.api.removeMember({ body: { memberIdOrEmail: owner.email, organizationId }, headers: own }),
      app.auth.api.removeTeam({ body: { teamId, organizationId }, headers: own }),
      app.auth.api.addTeamMember({ body: { teamId, userId: member.id, organizationId }, headers: own }),
      app.auth.api.leaveOrganization({ body: { organizationId }, headers }),
    ];
    for (const result of await Promise.allSettled(refused)) expect(result.status).toBe("rejected");
    await app.auth.api.listOrganizations({ headers });
    await app.auth.api.setActiveOrganization({ body: { organizationId }, headers });
    expect(entries).toEqual([]);

    enabled = false;
    await app.auth.api.removeTeam({ body: { teamId, organizationId }, headers });
    expect(entries).toEqual([]);
  });
});
