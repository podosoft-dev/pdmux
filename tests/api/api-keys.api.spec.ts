import type { APIRequestContext } from "@playwright/test";
import { ADMIN } from "../helpers/accounts";
import { expect, test } from "../helpers/disposable-users";
import { paths } from "../helpers/paths";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const origin = { origin: base };
const PASSWORD = "Podokit3e-Str0ng!pw";
// An app that closes its auth router to API keys (`authRouterOpenToKeys: false` in app-paths.ts)
// refuses every key on it, whatever the path: the checks of what a key may do there become
// checks that it is refused, with whatever reason the app's boundary gives.
const closedToKeys = !paths.authRouterOpenToKeys;
const refusedByRouter = { status: 403, code: "API_KEY_FORBIDDEN" };

type Playwright = { request: { newContext: (options: object) => Promise<APIRequestContext> } };

async function signedIn(playwright: Playwright, email: string, password: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const res = await ctx.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ctx;
}

// A request context that sends only the key: no cookie, no origin.
async function keyClient(playwright: Playwright, key: string): Promise<APIRequestContext> {
  return playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { "x-api-key": key } });
}

async function createKey(
  ctx: APIRequestContext,
  data: { name: string; tier: string; scopes?: string[]; [field: string]: unknown },
): Promise<{ id: string; key: string; tier: string; scopes: string[]; organizationId: string | null }> {
  const res = await ctx.post("/api/account/api-keys", { data });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function refusal(res: { status(): number; json(): Promise<unknown> }): Promise<{ status: number; code?: string; reason?: string }> {
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; details?: { reason?: string } }; code?: string; details?: { reason?: string } };
  const error = body.error ?? body;
  return { status: res.status(), code: error.code, reason: error.details?.reason };
}

test.describe("personal API keys", () => {
  test.beforeEach(async ({ playwright }) => {
    const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
    const caps = await (await admin.get("/api/account/capabilities")).json();
    await admin.dispose();
    test.skip(!caps?.apiKey, "api keys not enabled");
  });

  test("a read key reads as its user and cannot write", async ({ playwright, disposableUsers }) => {
    const email = `key-read-${Date.now()}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD });
    const owner = await signedIn(playwright, email, PASSWORD);
    const created = await createKey(owner, { name: "reader", tier: "read" });
    expect(created.key.startsWith("pdk_")).toBe(true);
    const client = await keyClient(playwright, created.key);

    const me = await client.get("/api/account/me");
    expect(me.status(), await me.text()).toBe(200);
    expect(JSON.stringify(await me.json())).toContain(email);
    expect(await refusal(await client.put("/api/account/locale", { data: { locale: "en" } })))
      .toEqual({ status: 403, code: "API_KEY_FORBIDDEN", reason: "read-only" });
    expect(await refusal(await client.post("/api/auth/update-user", { data: { name: "Changed" } })))
      .toMatchObject(closedToKeys ? refusedByRouter : { status: 403, code: "API_KEY_FORBIDDEN", reason: "read-only" });

    await Promise.all([client.dispose(), owner.dispose()]);
  });

  test("a write key writes, and administrator routes refuse it even for an administrator", async ({ playwright, disposableUsers }) => {
    const email = `key-write-${Date.now()}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD, role: "admin" });
    const owner = await signedIn(playwright, email, PASSWORD);
    const write = await createKey(owner, { name: "writer", tier: "write" });
    const client = await keyClient(playwright, write.key);

    expect((await client.put("/api/account/locale", { data: { locale: "en" } })).status()).toBe(200);
    expect(await refusal(await client.get("/api/admin/sessions?limit=1")))
      .toEqual({ status: 403, code: "API_KEY_FORBIDDEN", reason: "admin-tier" });
    // The same user's own session is an administrator.
    expect((await owner.get("/api/admin/sessions?limit=1")).status()).toBe(200);

    await Promise.all([client.dispose(), owner.dispose()]);
  });

  test("an admin key works only while its user is an administrator", async ({ playwright, disposableUsers }) => {
    const email = `key-admin-${Date.now()}@example.com`;
    const userId = await disposableUsers.create({ email, password: PASSWORD, role: "admin" });
    const owner = await signedIn(playwright, email, PASSWORD);
    const adminKey = await createKey(owner, { name: "operator", tier: "admin" });
    const client = await keyClient(playwright, adminKey.key);
    expect((await client.get("/api/admin/sessions?limit=1")).status()).toBe(200);

    const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
    const demoted = await admin.post("/api/auth/admin/set-role", { data: { userId, role: "user" } });
    expect(demoted.ok(), await demoted.text()).toBeTruthy();
    expect(await refusal(await client.get("/api/admin/sessions?limit=1")))
      .toMatchObject({ status: 403, code: "ADMIN_REQUIRED" });

    await Promise.all([client.dispose(), owner.dispose(), admin.dispose()]);
  });

  test("only an administrator can issue an admin key", async ({ playwright, disposableUsers }) => {
    const email = `key-tier-${Date.now()}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD });
    const owner = await signedIn(playwright, email, PASSWORD);
    expect(await refusal(await owner.post("/api/account/api-keys", { data: { name: "nope", tier: "admin" } })))
      .toMatchObject({ status: 403, code: "ADMIN_REQUIRED" });
    await owner.dispose();
  });

  test("a key cannot create a key, revoke one, or change the password", async ({ playwright, disposableUsers }) => {
    const email = `key-manage-${Date.now()}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD, role: "admin" });
    const owner = await signedIn(playwright, email, PASSWORD);
    const created = await createKey(owner, { name: "automation", tier: "admin" });
    const client = await keyClient(playwright, created.key);
    const forbidden = { status: 403, code: "API_KEY_FORBIDDEN", reason: "account-management" };

    expect(await refusal(await client.post("/api/account/api-keys", { data: { name: "minted", tier: "read" } }))).toEqual(forbidden);
    expect(await refusal(await client.delete(`/api/account/api-keys/${created.id}`))).toEqual(forbidden);
    expect(await refusal(await client.post("/api/auth/api-key/create", { data: { name: "minted" } }))).toMatchObject(forbidden);
    expect(await refusal(await client.post("/api/auth/change-password", {
      data: { currentPassword: PASSWORD, newPassword: "Another-Str0ng!pw" },
    }))).toMatchObject(forbidden);
    expect(await refusal(await client.get("/api/auth/list-sessions"))).toMatchObject(forbidden);
    // The person's password still works.
    await (await signedIn(playwright, email, PASSWORD)).dispose();

    await Promise.all([client.dispose(), owner.dispose()]);
  });

  test("access is set only by the server", async ({ playwright, disposableUsers }) => {
    const email = `key-server-${Date.now()}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD });
    const owner = await signedIn(playwright, email, PASSWORD);

    // Better Auth's own create and update are closed to HTTP callers.
    expect(await refusal(await owner.post("/api/auth/api-key/create", { data: { name: "direct" } })))
      .toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN", reason: "issue-through-account" });
    const created = await createKey(owner, {
      name: "limited",
      tier: "read",
      permissions: { access: ["admin"] },
      metadata: { organizationId: "elsewhere" },
    });
    expect(created).toMatchObject({ tier: "read", scopes: [], organizationId: null });
    expect(await refusal(await owner.post("/api/auth/api-key/update", {
      data: { keyId: created.id, metadata: { organizationId: "elsewhere" } },
    }))).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN", reason: "issue-through-account" });

    const listed = (await (await owner.get("/api/account/api-keys")).json()) as Array<{ id: string; tier: string; key?: string }>;
    expect(listed).toEqual([expect.objectContaining({ id: created.id, tier: "read" })]);
    expect(listed[0]?.key).toBeUndefined();

    // A revoked key stops working at once.
    expect((await owner.delete(`/api/account/api-keys/${created.id}`)).status()).toBe(204);
    const client = await keyClient(playwright, created.key);
    expect(await refusal(await client.get("/api/account/me"))).toMatchObject({ status: 401, code: "API_KEY_INVALID" });

    await Promise.all([client.dispose(), owner.dispose()]);
  });

  test("a key made in an organization reaches no other organization of its user", async ({ playwright, disposableUsers }) => {
    const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
    const caps = await (await admin.get("/api/account/capabilities")).json();
    await admin.dispose();
    test.skip(!caps?.organization, "organizations not enabled");
    const stamp = Date.now();
    const email = `key-orgs-${stamp}@example.com`;
    await disposableUsers.create({ email, password: PASSWORD });
    const guestId = await disposableUsers.create({ email: `key-guest-${stamp}@example.com`, password: PASSWORD });
    const owner = await signedIn(playwright, email, PASSWORD);
    const anywhere = await createKey(owner, { name: "anywhere", tier: "write" });
    const organizations: string[] = [];

    try {
      for (const name of ["own", "other"]) {
        const org = await owner.post("/api/auth/organization/create", { data: { name: `${name} ${stamp}`, slug: `${name}-${stamp}` } });
        expect(org.ok(), await org.text()).toBeTruthy();
        organizations.push((await org.json()).id as string);
      }
      const [own, other] = organizations as [string, string];
      expect((await owner.post("/api/auth/organization/set-active", { data: { organizationId: own } })).ok()).toBeTruthy();
      const created = await createKey(owner, { name: "in-own", tier: "write" });
      expect(created.organizationId).toBe(own);
      const client = await keyClient(playwright, created.key);
      const refused = { status: 403, code: "API_KEY_FORBIDDEN", reason: "organization" };

      expect(await refusal(await client.post("/api/account/org-member", { data: { organizationId: other, userId: guestId, role: "member" } }))).toEqual(refused);
      const authRefusal = closedToKeys ? refusedByRouter : refused;
      expect(await refusal(await client.post("/api/auth/organization/update", { data: { organizationId: other, data: { name: "Taken" } } }))).toMatchObject(authRefusal);
      expect(await refusal(await client.get(`/api/auth/organization/get-full-organization?organizationSlug=other-${stamp}`))).toMatchObject(authRefusal);
      expect(await refusal(await client.get("/api/auth/organization/get-full-organization?organizationId=missing"))).toMatchObject(authRefusal);
      const listed = async (ctx: APIRequestContext): Promise<string[]> =>
        ((await (await ctx.get("/api/auth/organization/list")).json()) as Array<{ id: string }>).map(({ id }) => id).sort();
      if (closedToKeys) expect(await refusal(await client.get("/api/auth/organization/list"))).toMatchObject(refusedByRouter);
      else expect(await listed(client)).toEqual([own]);
      expect(await listed(owner)).toEqual([...organizations].sort());

      const invited = await owner.post("/api/auth/organization/invite-member", {
        data: { email: `key-invited-${stamp}@example.com`, role: "member", organizationId: other },
      });
      expect(invited.ok(), await invited.text()).toBeTruthy();
      const invitationId = (await invited.json()).id as string;
      expect(await refusal(await client.get(`/api/auth/organization/get-invitation?id=${invitationId}`))).toMatchObject(authRefusal);
      expect(await refusal(await client.post("/api/auth/organization/cancel-invitation", { data: { invitationId } }))).toMatchObject(authRefusal);
      expect(await refusal(await client.get(`/api/auth/api-key/list?organizationId=${other}`))).toMatchObject(authRefusal);
      const keyNames = async (ctx: APIRequestContext): Promise<string[]> =>
        ((await (await ctx.get("/api/account/api-keys")).json()) as Array<{ name: string }>).map(({ name }) => name).sort();
      expect(await keyNames(client)).toEqual(["in-own"]);
      expect(await keyNames(owner)).toEqual(["anywhere", "in-own"]);

      const denials = paths.memberAddDenials;
      const addMember = { data: { organizationId: own, userId: guestId, role: "member" } };
      const added = await client.post("/api/account/org-member", addMember);
      if (denials) {
        expect(await refusal(added)).toStrictEqual({ status: 403, code: "API_KEY_FORBIDDEN", reason: denials.organization });
        expect((await owner.post("/api/account/org-member", addMember)).status()).toBe(201);
      } else {
        expect(added.status()).toBe(201);
      }
      const ownFull = await client.get("/api/auth/organization/get-full-organization");
      if (closedToKeys) expect(await refusal(ownFull)).toMatchObject(refusedByRouter);
      else expect(ownFull.status()).toBe(200);

      if (caps.teams) {
        const teamIds: string[] = [];
        for (const organizationId of [own, other]) {
          const team = await owner.post("/api/auth/organization/create-team", { data: { name: `Team ${stamp}`, organizationId } });
          expect(team.ok(), await team.text()).toBeTruthy();
          teamIds.push((await team.json()).id as string);
        }
        const teams = (await (await client.get("/api/account/teams")).json()) as Array<{ organizationId: string }>;
        expect([...new Set(teams.map(({ organizationId }) => organizationId))]).toEqual([own]);
        const [ownTeam, otherTeam] = teamIds as [string, string];
        expect(await refusal(await client.get(`/api/account/team-members?organizationId=${other}&teamId=${otherTeam}`))).toEqual(refused);
        const teamDenial = denials ? { status: 403, code: "API_KEY_FORBIDDEN", reason: denials.team } : refused;
        expect(await refusal(await client.post("/api/account/team-member", { data: { teamId: otherTeam, userId: guestId } }))).toStrictEqual(teamDenial);
        const addToTeam = { data: { teamId: ownTeam, userId: guestId } };
        const joined = await client.post("/api/account/team-member", addToTeam);
        if (denials) {
          expect(await refusal(joined)).toStrictEqual(teamDenial);
          expect((await owner.post("/api/account/team-member", addToTeam)).status()).toBe(201);
        } else {
          expect(joined.status()).toBe(201);
        }
      }

      // A key made before any organization was active is judged by its user's role everywhere.
      const unbound = await keyClient(playwright, anywhere.key);
      expect(anywhere.organizationId).toBeNull();
      const otherFull = await unbound.get(`/api/auth/organization/get-full-organization?organizationId=${other}`);
      if (closedToKeys) {
        expect(await refusal(await unbound.get("/api/auth/organization/list"))).toMatchObject(refusedByRouter);
        expect(await refusal(otherFull)).toMatchObject(refusedByRouter);
      } else {
        expect(await listed(unbound)).toEqual([...organizations].sort());
        expect(otherFull.status()).toBe(200);
      }
      await Promise.all([client.dispose(), unbound.dispose()]);
    } finally {
      for (const organizationId of organizations) await owner.post("/api/auth/organization/delete", { data: { organizationId } });
      await owner.dispose();
    }
  });

  test("a key made in an organization acts in it, and stops when the membership ends", async ({ playwright, disposableUsers }) => {
    const admin = await signedIn(playwright, ADMIN.email, ADMIN.password);
    const caps = await (await admin.get("/api/account/capabilities")).json();
    test.skip(!caps?.organization, "organizations not enabled");
    const stamp = Date.now();
    const email = `key-org-${stamp}@example.com`;
    const userId = await disposableUsers.create({ email, password: PASSWORD });
    const org = await admin.post("/api/auth/organization/create", { data: { name: `Keys ${stamp}`, slug: `keys-${stamp}` } });
    expect(org.ok(), await org.text()).toBeTruthy();
    const organizationId = (await org.json()).id as string;

    try {
      const added = await admin.post("/api/account/org-member", { data: { organizationId, userId, role: "member" } });
      expect(added.ok(), await added.text()).toBeTruthy();
      const owner = await signedIn(playwright, email, PASSWORD);
      expect((await owner.post("/api/auth/organization/set-active", { data: { organizationId } })).ok()).toBeTruthy();
      const created = await createKey(owner, { name: "in-org", tier: "write" });
      expect(created.organizationId).toBe(organizationId);
      const client = await keyClient(playwright, created.key);

      const session = (await (await client.get("/api/auth/get-session")).json()) as { session: { activeOrganizationId: string | null } };
      expect(session.session.activeOrganizationId).toBe(organizationId);
      expect((await client.get("/api/account/me")).status()).toBe(200);

      const removed = await admin.post("/api/auth/organization/remove-member", {
        data: { memberIdOrEmail: email, organizationId },
      });
      expect(removed.ok(), await removed.text()).toBeTruthy();
      const gone = { status: 403, code: "API_KEY_FORBIDDEN", reason: "organization" };
      expect(await refusal(await client.get("/api/account/me"))).toEqual(gone);
      expect(await refusal(await client.get("/api/auth/get-session"))).toMatchObject(gone);

      await Promise.all([client.dispose(), owner.dispose()]);
    } finally {
      await admin.post("/api/auth/organization/delete", { data: { organizationId } });
      await admin.dispose();
    }
  });
});
