import type { APIRequestContext, APIResponse } from "@playwright/test";
import { ADMIN } from "../helpers/accounts";
import { expect, test } from "../helpers/disposable-users";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";

type Playwright = { request: { newContext: (options: object) => Promise<APIRequestContext> } };

async function signedIn(playwright: Playwright, email: string, password = PASSWORD): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const res = await ctx.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ctx;
}

async function organizationsEnabled(admin: APIRequestContext): Promise<boolean> {
  return Boolean((await (await admin.get("/api/account/capabilities")).json())?.organization);
}

async function createOrganization(owner: APIRequestContext, label: string): Promise<string> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const res = await owner.post("/api/auth/organization/create", { data: { name: `${label} ${stamp}`, slug: `${label}-${stamp}` } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()).id as string;
}

function addMember(caller: APIRequestContext, organizationId: string, userId: string, role: string): Promise<APIResponse> {
  return caller.post("/api/account/org-member", { data: { organizationId, userId, role } });
}

async function refusal(response: APIResponse): Promise<{ status: number; code: string | undefined }> {
  const body = (await response.json()) as { error?: { code?: string } };
  return { status: response.status(), code: body.error?.code };
}

async function memberRoles(member: APIRequestContext, organizationId: string): Promise<Record<string, string>> {
  const res = await member.get(`/api/auth/organization/get-full-organization?organizationId=${organizationId}`);
  expect(res.ok(), await res.text()).toBeTruthy();
  const { members } = (await res.json()) as { members: Array<{ userId: string; role: string }> };
  return Object.fromEntries(members.map((entry) => [entry.userId, entry.role]));
}

async function activeOrganization(ctx: APIRequestContext): Promise<string | null> {
  const body = (await (await ctx.get("/api/auth/get-session")).json()) as { session: { activeOrganizationId?: string | null } };
  return body.session.activeOrganizationId ?? null;
}

test("only members who may create members add one, and only an owner makes an owner", async ({ playwright, disposableUsers }) => {
  test.slow();
  const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
  test.skip(!(await organizationsEnabled(admin)), "organizations not enabled");
  const stamp = Date.now();
  const email = (name: string): string => `org-${name}-${stamp}@example.com`;
  const ids: Record<string, string> = {};
  for (const name of ["outsider", "manager", "member", "target"]) {
    ids[name] = await disposableUsers.create({ email: email(name), password: PASSWORD });
  }
  const organizationId = await createOrganization(admin, "members");
  const [outsider, manager, member] = await Promise.all(["outsider", "manager", "member"].map((name) => signedIn(playwright, email(name))));

  try {
    // Someone who only knows the organization's id learns nothing and joins nothing.
    const notFound = { status: 404, code: "ORGANIZATION_NOT_FOUND" };
    expect(await refusal(await addMember(outsider!, organizationId, ids.outsider!, "owner"))).toEqual(notFound);
    expect(await refusal(await addMember(outsider!, organizationId, ids.target!, "member"))).toEqual(notFound);
    expect(await refusal(await addMember(outsider!, "no-such-organization", ids.outsider!, "owner"))).toEqual(notFound);

    expect((await addMember(admin, organizationId, ids.manager!, "manager")).status()).toBe(201);
    expect((await addMember(admin, organizationId, ids.member!, "member")).status()).toBe(201);

    const forbidden = { status: 403, code: "ORGANIZATION_FORBIDDEN" };
    expect(await refusal(await addMember(member!, organizationId, ids.target!, "member"))).toEqual(forbidden);
    for (const role of ["owner", "member,owner", " owner "]) {
      expect(await refusal(await addMember(manager!, organizationId, ids.target!, role))).toEqual(forbidden);
    }
    for (const role of ["superuser", "member,superuser", " , "]) {
      expect(await refusal(await addMember(admin, organizationId, ids.target!, role))).toEqual({ status: 400, code: "ORGANIZATION_ROLE_INVALID" });
    }
    const roles = await memberRoles(admin, organizationId);
    expect(Object.keys(roles)).toHaveLength(3);
    expect(roles[ids.outsider!]).toBeUndefined();

    // Requests for the same person at once store one membership.
    const atOnce = await Promise.all([1, 2, 3].map(() => addMember(manager!, organizationId, ids.target!, "member")));
    expect(atOnce.map((response) => response.status()).sort()).toEqual([201, 400, 400]);
    expect(await refusal(await addMember(admin, organizationId, ids.target!, "member")))
      .toEqual({ status: 400, code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" });
    expect((await addMember(admin, organizationId, ids.outsider!, "owner")).status()).toBe(201);
    expect((await memberRoles(admin, organizationId))[ids.outsider!]).toBe("owner");
  } finally {
    await admin.post("/api/auth/organization/delete", { data: { organizationId } });
    await Promise.all([admin, outsider!, manager!, member!].map((ctx) => ctx.dispose()));
  }
});

test("everyone who leaves an organization stops acting in it on every device", async ({ playwright, disposableUsers }) => {
  test.slow();
  const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
  test.skip(!(await organizationsEnabled(admin)), "organizations not enabled");
  const email = `org-leaver-${Date.now()}@example.com`;
  const userId = await disposableUsers.create({ email, password: PASSWORD });
  const organizationId = await createOrganization(admin, "leavers");
  const otherId = await createOrganization(admin, "others");
  const devices = [await signedIn(playwright, email), await signedIn(playwright, email), await signedIn(playwright, email)] as const;
  const [laptop, phone, elsewhere] = devices;
  const setActive = async (ctx: APIRequestContext, id: string): Promise<void> => {
    const res = await ctx.post("/api/auth/organization/set-active", { data: { organizationId: id } });
    expect(res.ok(), await res.text()).toBeTruthy();
  };
  const join = async (): Promise<void> => {
    const res = await addMember(admin, organizationId, userId, "member");
    expect(res.status(), await res.text()).toBe(201);
    await setActive(laptop, organizationId);
    await setActive(phone, organizationId);
    expect([await activeOrganization(laptop), await activeOrganization(phone)]).toEqual([organizationId, organizationId]);
  };

  try {
    expect((await addMember(admin, otherId, userId, "member")).status()).toBe(201);
    await setActive(elsewhere, otherId);

    // Removed by a manager of the organization.
    await join();
    const removed = await admin.post("/api/auth/organization/remove-member", { data: { memberIdOrEmail: email, organizationId } });
    expect(removed.ok(), await removed.text()).toBeTruthy();
    expect([await activeOrganization(laptop), await activeOrganization(phone)]).toEqual([null, null]);

    // Leaving on one device ends it on the other.
    await join();
    const left = await laptop.post("/api/auth/organization/leave", { data: { organizationId } });
    expect(left.ok(), await left.text()).toBeTruthy();
    expect([await activeOrganization(laptop), await activeOrganization(phone)]).toEqual([null, null]);

    // The organization is deleted.
    await join();
    const deleted = await admin.post("/api/auth/organization/delete", { data: { organizationId } });
    expect(deleted.ok(), await deleted.text()).toBeTruthy();
    expect([await activeOrganization(laptop), await activeOrganization(phone)]).toEqual([null, null]);

    // Another organization stays active, and everyone stays signed in.
    expect(await activeOrganization(elsewhere)).toBe(otherId);
    for (const device of devices) expect((await device.get("/api/account/me")).status()).toBe(200);
  } finally {
    for (const id of [organizationId, otherId]) await admin.post("/api/auth/organization/delete", { data: { organizationId: id } });
    await Promise.all([admin, ...devices].map((ctx) => ctx.dispose()));
  }
});

test("an old invitation neither adds a second membership nor undoes a removal", async ({ playwright, disposableUsers }) => {
  const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
  test.skip(!(await organizationsEnabled(admin)), "organizations not enabled");
  const email = `org-invited-${Date.now()}@example.com`;
  const userId = await disposableUsers.create({ email, password: PASSWORD });
  const guest = await signedIn(playwright, email);
  const organizationId = await createOrganization(admin, "invited");
  const invite = async (role: string): Promise<string> => {
    const res = await admin.post("/api/auth/organization/invite-member", { data: { email, role, organizationId } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()).id as string;
  };
  const accept = async (invitationId: string): Promise<{ status: number; code?: string }> => {
    const res = await guest.post("/api/auth/organization/accept-invitation", { data: { invitationId } });
    return { status: res.status(), ...(res.ok() ? {} : { code: ((await res.json()) as { code?: string }).code }) };
  };

  try {
    const old = await invite("admin");
    expect((await addMember(admin, organizationId, userId, "member")).status()).toBe(201);
    expect(await accept(old)).toEqual({ status: 400, code: "INVITATION_NOT_FOUND" });
    expect((await memberRoles(admin, organizationId))[userId]).toBe("member");

    const removed = await admin.post("/api/auth/organization/remove-member", { data: { memberIdOrEmail: email, organizationId } });
    expect(removed.ok(), await removed.text()).toBeTruthy();
    expect(await accept(old)).toEqual({ status: 400, code: "INVITATION_NOT_FOUND" });
    expect((await memberRoles(admin, organizationId))[userId]).toBeUndefined();

    expect(await accept(await invite("member"))).toEqual({ status: 200 });
    expect((await memberRoles(admin, organizationId))[userId]).toBe("member");
  } finally {
    await admin.post("/api/auth/organization/delete", { data: { organizationId } });
    await Promise.all([admin, guest].map((ctx) => ctx.dispose()));
  }
});
