import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { UniqueOrganizationMembers1797400200000 } from "../migrations/1797400200000-UniqueOrganizationMembers";
import { addMemberOnce } from "./org-members";
import { organizationMembership } from "./organization-hooks";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";

type Role = "owner" | "admin" | "manager" | "member";

let app: OrganizationTestAuth;
let owner: TestUser;
let admin: TestUser;
let guest: TestUser;
let organizationId: string;

beforeEach(async () => {
  app = await startOrganizationAuth((sql) => {
    const { organizationHooks, plugin } = organizationMembership({ database: () => sql, changed: () => undefined });
    return { organizationHooks, plugins: [plugin] };
  });
  owner = await app.user("owner");
  admin = await app.user("admin");
  guest = await app.user("guest");
  organizationId = await app.organization(owner, "acme");
  await app.addMember(organizationId, admin, "admin");
});

afterEach(async () => {
  await app.close();
});

async function invite(inviter: TestUser, user: TestUser, role: Role): Promise<string> {
  const body = { email: user.email, role, organizationId };
  return (await app.auth.api.createInvitation({ body, headers: inviter.sessions[0]! })).id;
}
const accept = (user: TestUser, invitationId: string): Promise<unknown> =>
  app.auth.api.acceptInvitation({ body: { invitationId }, headers: user.sessions[0]! });
const remove = (user: TestUser): Promise<unknown> =>
  app.auth.api.removeMember({ body: { memberIdOrEmail: user.email, organizationId }, headers: owner.sessions[0]! });

async function roles(user: TestUser): Promise<string[]> {
  const rows = await app.sql<Array<{ role: string }>>`
    SELECT "role" FROM "member" WHERE "userId" = ${user.id} AND "organizationId" = ${organizationId} ORDER BY "role"
  `;
  return rows.map(({ role }) => role);
}
const refused = (code: string): unknown => expect.objectContaining({ body: expect.objectContaining({ code }) });

describe("invitations", () => {
  test("let someone in once, with the invited role", async () => {
    const invitation = await invite(admin, guest, "manager");
    await accept(guest, invitation);
    expect(await roles(guest)).toEqual(["manager"]);
    await expect(accept(guest, invitation)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
  });

  test("add no second membership to someone who was added meanwhile", async () => {
    const invitation = await invite(owner, guest, "admin");
    await app.addMember(organizationId, guest);
    await expect(accept(guest, invitation)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
    // One that an earlier version left open.
    await app.sql`UPDATE "invitation" SET "status" = 'pending' WHERE "id" = ${invitation}`;
    await expect(accept(guest, invitation)).rejects.toEqual(refused("USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION"));
    expect(await roles(guest)).toEqual(["member"]);
  });

  test("do not bring back someone who was removed or left", async () => {
    for (const end of [
      (): Promise<unknown> => remove(guest),
      (): Promise<unknown> => app.auth.api.leaveOrganization({ body: { organizationId }, headers: guest.sessions[0]! }),
    ]) {
      const invitation = await invite(owner, guest, "admin");
      await app.addMember(organizationId, guest);
      await end();
      await expect(accept(guest, invitation)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
      expect(await roles(guest)).toEqual([]);
    }
    // A new invitation does.
    await accept(guest, await invite(owner, guest, "member"));
    expect(await roles(guest)).toEqual(["member"]);
  });

  test("end when the person joins another way, whatever their address is later", async () => {
    const invitation = await invite(owner, guest, "admin");
    await app.addMember(organizationId, guest);
    const setEmail = (email: string): Promise<unknown> => app.sql`UPDATE "user" SET "email" = ${email} WHERE "id" = ${guest.id}`;
    await setEmail("elsewhere@example.com");
    await app.auth.api.removeMember({
      body: { memberIdOrEmail: "elsewhere@example.com", organizationId },
      headers: owner.sessions[0]!,
    });
    await setEmail(guest.email);
    await expect(accept(guest, invitation)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
    expect(await roles(guest)).toEqual([]);
  });

  test("leave the address free for others when whoever sent them may not invite any more", async () => {
    const reinvited = await app.user("reinvited");
    await invite(admin, guest, "member");
    await invite(admin, reinvited, "member");
    const kept = await app.user("kept");
    const fromOwner = await invite(owner, kept, "member");
    const [row] = await app.sql<Array<{ id: string }>>`SELECT "id" FROM "member" WHERE "userId" = ${admin.id}`;
    const setRole = (role: Role): Promise<unknown> =>
      app.auth.api.updateMemberRole({ body: { memberId: row!.id, role, organizationId }, headers: owner.sessions[0]! });

    // A manager may still invite, so the invitations stay.
    await setRole("manager");
    await expect(invite(owner, guest, "member")).rejects.toEqual(refused("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION"));
    await setRole("member");
    await accept(guest, await invite(owner, guest, "member"));
    await accept(reinvited, await invite(owner, reinvited, "manager"));
    await accept(kept, fromOwner);
    expect([await roles(guest), await roles(reinvited), await roles(kept)]).toEqual([["member"], ["manager"], ["member"]]);

    const last = await app.user("last");
    await setRole("admin");
    await invite(admin, last, "member");
    await remove(admin);
    await accept(last, await invite(owner, last, "admin"));
    expect(await roles(last)).toEqual(["admin"]);
  });

  test("end with the right of whoever sent them", async () => {
    const fromAdmin = await invite(admin, guest, "admin");
    const member = await app.sql<Array<{ id: string }>>`SELECT "id" FROM "member" WHERE "userId" = ${admin.id}`;
    const setRole = (role: Role): Promise<unknown> =>
      app.auth.api.updateMemberRole({ body: { memberId: member[0]!.id, role, organizationId }, headers: owner.sessions[0]! });
    await setRole("member");
    await expect(accept(guest, fromAdmin)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
    await setRole("admin");
    await remove(admin);
    await expect(accept(guest, fromAdmin)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
    expect(await roles(guest)).toEqual([]);

    // Someone who stopped being an owner cannot make one any more.
    const second = await app.user("second");
    await app.addMember(organizationId, second, "owner");
    const heir = await app.user("heir");
    const toOwner = await invite(second, heir, "owner");
    const [row] = await app.sql<Array<{ id: string }>>`SELECT "id" FROM "member" WHERE "userId" = ${second.id}`;
    await app.auth.api.updateMemberRole({ body: { memberId: row!.id, role: "admin", organizationId }, headers: owner.sessions[0]! });
    await expect(accept(heir, toOwner)).rejects.toEqual(refused("INVITATION_NOT_FOUND"));
    expect(await roles(heir)).toEqual([]);
  });
});

describe("one membership per person", () => {
  test("holds when two requests add the same person at once", async () => {
    const isMember = { name: "AppException", code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", statusCode: 400 };
    const add = (): Promise<unknown> =>
      addMemberOnce(app.sql, guest.id, organizationId, () => app.addMember(organizationId, guest));
    const results = await Promise.allSettled([add(), add(), add()]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toMatchObject(isMember);
    }
    expect(await roles(guest)).toEqual(["member"]);
    await expect(add()).rejects.toMatchObject(isMember);

    const failure = new Error("no database");
    const other = await app.user("other");
    await expect(addMemberOnce(app.sql, other.id, organizationId, () => Promise.reject(failure))).rejects.toBe(failure);
  });

  test("is restored by the migration, which keeps the highest role", async () => {
    const migration = new UniqueOrganizationMembers1797400200000();
    await migration.down(app.migrations);
    const duplicate = (user: TestUser, role: string, createdAt: string): Promise<unknown> => app.sql`
      INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
      VALUES (${`${user.id}-${role}`}, ${organizationId}, ${user.id}, ${role}, ${createdAt})
    `;
    await duplicate(owner, "member", "2020-01-01T00:00:00.000Z");
    await duplicate(admin, "member, manager", "2020-01-01T00:00:00.000Z");
    await duplicate(guest, "member", "2021-01-01T00:00:00.000Z");
    await duplicate(guest, "reviewer", "2022-01-01T00:00:00.000Z");
    // A role name that differs in case grants nothing.
    const second = await app.user("second");
    await duplicate(second, "Owner", "2020-01-01T00:00:00.000Z");
    await duplicate(second, "admin", "2021-01-01T00:00:00.000Z");

    await migration.up(app.migrations);

    expect([await roles(owner), await roles(admin), await roles(guest), await roles(second)])
      .toEqual([["owner"], ["admin"], ["reviewer"], ["admin"]]);
    await expect(duplicate(owner, "admin", "2022-01-01T00:00:00.000Z")).rejects.toThrow(/UNIQUE/);
  });
});
