import { expect, test } from "@playwright/test";
import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { ADMIN, USER } from "../helpers/accounts";
import { smsSinkReachable, waitForSmsOtp } from "../helpers/sms";
import { totpCode } from "../helpers/totp";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const origin = { origin: base };

// Accounts are created by the `setup` project (this `api` project depends on it).
test("account/me is 401 when unauthenticated @smoke", async ({ request }) => {
  const res = await request.get("/api/account/me", { headers: origin });
  expect(res.status()).toBe(401);
});

test("rejects a breached password on sign-up", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await ctx.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.passwordBreachCheck, "breach check not enabled");
  // "password" is one of the most-breached passwords; Have I Been Pwned rejects it.
  const res = await ctx.post("/api/auth/sign-up/email", {
    data: { name: "Pwned", email: `pwned-${Date.now()}@example.com`, password: "password" },
  });
  expect(res.ok()).toBeFalsy();
  await ctx.dispose();
});

test("phone number: verify with the code delivered to the SMS sink", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.phoneNumber, "phone number not enabled");
  test.skip(!(await smsSinkReachable()), "SMS sink not reachable");
  const email = `phone-${Date.now()}@example.com`;
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: "Podokit3e-Str0ng!pw", name: "Phone" } });
  // Unique number per run so the "phone already exists" guard never trips.
  const phone = `+1555${Date.now().toString().slice(-7)}`;

  const sent = await ctx.post("/api/auth/phone-number/send-otp", { data: { phoneNumber: phone } });
  expect(sent.ok()).toBeTruthy();
  const code = await waitForSmsOtp(phone); // read the real code back from the sink

  const verified = await ctx.post("/api/auth/phone-number/verify", {
    data: { phoneNumber: phone, code, updatePhoneNumber: true },
  });
  expect(verified.ok()).toBeTruthy();
  const session = await (await ctx.get("/api/auth/get-session")).json();
  expect(session?.user?.phoneNumber).toBe(phone);
  expect(session?.user?.phoneNumberVerified).toBe(true);
  await ctx.dispose();
});

test("two-factor: enable with a real TOTP code and require it at sign-in @smoke", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.twoFactor, "two-factor not enabled");
  const email = `tf-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "TF" } });

  // Enable 2FA and confirm it with a code computed from the returned otpauth URI.
  const enable = await (await ctx.post("/api/auth/two-factor/enable", { data: { password: pw } })).json();
  expect(typeof enable.totpURI).toBe("string");
  const verified = await ctx.post("/api/auth/two-factor/verify-totp", { data: { code: totpCode(enable.totpURI) } });
  expect(verified.ok()).toBeTruthy();

  // A fresh sign-in must now be challenged for the second factor (no full session).
  const ctx2 = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const signin = await (await ctx2.post("/api/auth/sign-in/email", { data: { email, password: pw } })).json();
  expect(signin.twoFactorRedirect).toBe(true);
  const session = await (await ctx2.get("/api/auth/get-session")).json();
  expect(session?.user).toBeFalsy();
  await ctx.dispose();
  await ctx2.dispose();
});

test("two-factor: a backup code completes sign-in and is single-use", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.twoFactor, "two-factor not enabled");
  const email = `tf-bc-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "BC" } });

  // Enable 2FA; the enable response includes the one-time backup codes.
  const enable = await (await ctx.post("/api/auth/two-factor/enable", { data: { password: pw } })).json();
  await ctx.post("/api/auth/two-factor/verify-totp", { data: { code: totpCode(enable.totpURI) } });
  const backupCodes = enable.backupCodes as string[];
  expect(Array.isArray(backupCodes)).toBe(true);
  expect(backupCodes.length).toBeGreaterThan(0);
  const code = backupCodes[0]!;

  // A backup code completes a challenged sign-in (no authenticator needed).
  const ctx2 = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const signin = await (await ctx2.post("/api/auth/sign-in/email", { data: { email, password: pw } })).json();
  expect(signin.twoFactorRedirect).toBe(true);
  const used = await ctx2.post("/api/auth/two-factor/verify-backup-code", { data: { code } });
  expect(used.ok()).toBeTruthy();
  const session = await (await ctx2.get("/api/auth/get-session")).json();
  expect(session?.user?.email).toBe(email);

  // The same code is single-use: a new challenge cannot reuse it.
  const ctx3 = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await ctx3.post("/api/auth/sign-in/email", { data: { email, password: pw } });
  const reuse = await ctx3.post("/api/auth/two-factor/verify-backup-code", { data: { code } });
  expect(reuse.ok()).toBeFalsy();

  await ctx.dispose();
  await ctx2.dispose();
  await ctx3.dispose();
});

test("two-factor: regenerating backup codes invalidates the old set", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.twoFactor, "two-factor not enabled");
  const email = `tf-rg-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "RG" } });
  const enable = await (await ctx.post("/api/auth/two-factor/enable", { data: { password: pw } })).json();
  await ctx.post("/api/auth/two-factor/verify-totp", { data: { code: totpCode(enable.totpURI) } });
  const oldCode = (enable.backupCodes as string[])[0]!;

  // Regenerating returns a fresh set; the previous codes are replaced.
  const regen = await (await ctx.post("/api/auth/two-factor/generate-backup-codes", { data: { password: pw } })).json();
  const newCodes = regen.backupCodes as string[];
  expect(Array.isArray(newCodes)).toBe(true);
  expect(newCodes.length).toBeGreaterThan(0);
  expect(newCodes).not.toContain(oldCode);

  // An old code no longer completes a challenge; a new one does.
  const ctxOld = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await ctxOld.post("/api/auth/sign-in/email", { data: { email, password: pw } });
  expect((await ctxOld.post("/api/auth/two-factor/verify-backup-code", { data: { code: oldCode } })).ok()).toBeFalsy();

  const ctxNew = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await ctxNew.post("/api/auth/sign-in/email", { data: { email, password: pw } });
  expect((await ctxNew.post("/api/auth/two-factor/verify-backup-code", { data: { code: newCodes[0]! } })).ok()).toBeTruthy();

  await ctx.dispose();
  await ctxOld.dispose();
  await ctxNew.dispose();
});

test("require-2fa: gates an un-enrolled user until they enrol", { tag: "@exclusive" }, async ({ playwright }) => {
  test.slow();
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await admin.get("/api/account/capabilities")).json();
  test.skip(!caps?.twoFactor, "two-factor not enabled");
  await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });

  const user = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const email = `rq-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  await user.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "RQ" } });

  try {
    // Turn the policy on (admin; the toggle endpoint is allow-listed by the guard).
    await admin.put("/api/account/settings", { data: { require2fa: true } });
    // Capabilities carry the same policy as the dedicated endpoint.
    await expect(async () => {
      expect((await (await admin.get("/api/account/capabilities")).json()).require2fa).toBe(true);
      expect(await (await admin.get("/api/account/require-2fa")).json()).toEqual({ require2fa: true });
    }).toPass({ timeout: 8000 });
    // The guard caches for a few seconds — poll until the un-enrolled user is gated.
    await expect(async () => {
      expect((await user.get("/api/account/me")).status()).toBe(403);
    }).toPass({ timeout: 8000 });

    // Enrolling restores access.
    const enable = await (await user.post("/api/auth/two-factor/enable", { data: { password: pw } })).json();
    await user.post("/api/auth/two-factor/verify-totp", { data: { code: totpCode(enable.totpURI) } });
    expect((await user.get("/api/account/me")).status()).toBe(200);
  } finally {
    // Always turn it back off so the shared (un-enrolled) sessions aren't gated.
    await admin.put("/api/account/settings", { data: { require2fa: false } });
    await expect(async () => {
      const probe = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
      await probe.post("/api/auth/sign-in/email", { data: { email: USER.email, password: USER.password } });
      const status = (await probe.get("/api/account/me")).status();
      await probe.dispose();
      expect(status).toBe(200);
    }).toPass({ timeout: 8000 });
    await admin.dispose();
    await user.dispose();
  }
});

test("multi-session holds several accounts and switches between them", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.multiSession, "multi-session not enabled");
  const pw = "Podokit3e-Str0ng!pw";
  const a = `ms-a-${Date.now()}@example.com`;
  const b = `ms-b-${Date.now()}@example.com`;
  await ctx.post("/api/auth/sign-up/email", { data: { email: a, password: pw, name: "A" } });
  await ctx.post("/api/auth/sign-up/email", { data: { email: b, password: pw, name: "B" } });
  type Device = { session: { token: string }; user: { email: string } };
  const devices = (await (await ctx.get("/api/auth/multi-session/list-device-sessions")).json()) as Device[];
  expect(devices.length).toBeGreaterThanOrEqual(2);
  // most recent sign-up is active; switch back to the first account
  const first = devices.find((d) => d.user?.email === a);
  expect(first?.session?.token).toBeTruthy();
  await ctx.post("/api/auth/multi-session/set-active", { data: { sessionToken: first!.session.token } });
  const session = await (await ctx.get("/api/auth/get-session")).json();
  expect(session?.user?.email).toBe(a);
  await ctx.dispose();
});

test("a user can sign in with a username", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.username, "username not enabled");
  const email = `uname-${Date.now()}@example.com`;
  const uname = `user${Date.now()}`;
  const pw = "Podokit3e-Str0ng!pw";
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "Uname" } });
  expect((await ctx.post("/api/auth/update-user", { data: { username: uname } })).ok()).toBeTruthy();
  await ctx.dispose();
  const ctx2 = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const signedIn = await ctx2.post("/api/auth/sign-in/username", { data: { username: uname, password: pw } });
  expect(signedIn.ok()).toBeTruthy();
  const session = await (await ctx2.get("/api/auth/get-session")).json();
  expect(session?.user?.username).toBe(uname);
  await ctx2.dispose();
});

test("bearer token authenticates API requests without a cookie", async ({ playwright }) => {
  const email = `bearer-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  const signup = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await signup.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "Bearer" } });
  const signIn = await signup.post("/api/auth/sign-in/email", { data: { email, password: pw } });
  expect(signIn.ok()).toBeTruthy();
  // The bearer plugin accepts the session token as `Authorization: Bearer`. Take it
  // from the session cookie the sign-in set (equivalent to the set-auth-token header).
  const state = await signup.storageState();
  const token = state.cookies.find((c) => c.name.endsWith("session_token"))?.value;
  expect(token, "sign-in set a session token").toBeTruthy();
  await signup.dispose();
  // Fresh context = no session cookie; authenticate purely via the bearer header.
  const api = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  expect((await api.get("/api/account/me")).status()).toBe(401);
  const authed = await api.get("/api/account/me", { headers: { Authorization: `Bearer ${token}` } });
  expect(authed.ok()).toBeTruthy();
  expect((await authed.json())?.email).toBe(email);
  // Only the signed value authenticates; the bare token before the signature does not.
  const unsigned = decodeURIComponent(token ?? "").split(".")[0];
  const rejected = await api.get("/api/account/me", { headers: { Authorization: `Bearer ${unsigned}` } });
  expect(rejected.status()).toBe(401);
  await api.dispose();
});

test("a session JWT is issued on request and verifies against the JWKS", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const email = `jwt-${Date.now()}@example.com`;
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: "Podokit3e-Str0ng!pw", name: "JWT" } });
  // Session reads do not sign a JWT; a client that needs one requests it here.
  const issued = await ctx.get("/api/auth/token");
  expect(issued.ok(), await issued.text()).toBeTruthy();
  const token = String((await issued.json())?.token ?? "");
  const [header = "", payload = "", signature = ""] = token.split(".");
  const { kid } = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { kid?: string };
  const jwks = (await (await ctx.get("/api/auth/jwks")).json()) as { keys: Array<JsonWebKey & { kid?: string }> };
  const key = jwks.keys.find((candidate) => candidate.kid === kid);
  expect(key, "the token's signing key is published").toBeTruthy();
  const valid = verify(
    null,
    Buffer.from(`${header}.${payload}`),
    createPublicKey({ key: key ?? {}, format: "jwk" }),
    Buffer.from(signature, "base64url"),
  );
  expect(valid).toBe(true);
  expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.email).toBe(email);
  await ctx.dispose();
});

test("a user can create, list and revoke a personal API key", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.apiKey, "api keys not enabled");
  const email = `apikey-${Date.now()}@example.com`;
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: "Podokit3e-Str0ng!pw", name: "Key" } });

  const created = await ctx.post("/api/account/api-keys", { data: { name: "ci", tier: "read" } });
  expect(created.status(), await created.text()).toBe(201);
  const key = (await created.json())?.key as string;
  expect(typeof key).toBe("string");
  expect(key.length).toBeGreaterThan(0);

  const keys = (await (await ctx.get("/api/account/api-keys")).json()) as Array<{ id: string; name: string | null; tier: string }>;
  expect(keys.some((k) => k.name === "ci" && k.tier === "read")).toBeTruthy();

  const del = await ctx.delete(`/api/account/api-keys/${keys[0]?.id}`);
  expect(del.status()).toBe(204);
  await ctx.dispose();
});

test("access control enforces custom role permissions @smoke", async ({ playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const caps = await (await admin.get("/api/account/capabilities")).json();
  expect(caps.roles).toEqual(expect.arrayContaining(["admin", "moderator", "user"]));

  // A default user lacks the content:create permission.
  const email = `ac-${Date.now()}@example.com`;
  const pw = "Podokit3e-Str0ng!pw";
  const u = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await u.post("/api/auth/sign-up/email", { data: { email, password: pw, name: "AC" } });
  const before = await (await u.post("/api/auth/admin/has-permission", { data: { permissions: { content: ["create"] } } })).json();
  expect(before.success).toBeFalsy();
  const me = await (await u.get("/api/auth/get-session")).json();
  await u.dispose();

  // Promote to moderator; a fresh session now passes the same check.
  const set = await admin.post("/api/auth/admin/set-role", { data: { userId: me.user.id, role: "moderator" } });
  expect(set.ok()).toBeTruthy();
  const u2 = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await u2.post("/api/auth/sign-in/email", { data: { email, password: pw } });
  const after = await (await u2.post("/api/auth/admin/has-permission", { data: { permissions: { content: ["create"] } } })).json();
  expect(after.success).toBeTruthy();
  await u2.dispose();
  await admin.dispose();
});

test("a user can create, list and delete an organization @smoke", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const email = `org-${Date.now()}@example.com`;
  await ctx.post("/api/auth/sign-up/email", { data: { email, password: "Podokit3e-Str0ng!pw", name: "Org" } });

  const slug = `acme-${Date.now()}`;
  const created = await ctx.post("/api/auth/organization/create", { data: { name: "Acme", slug } });
  expect(created.ok()).toBeTruthy();
  const orgId = (await created.json())?.id as string;
  expect(typeof orgId).toBe("string");

  const list = (await (await ctx.get("/api/auth/organization/list")).json()) as Array<{ id: string; slug: string }>;
  expect(list.some((o) => o.slug === slug)).toBeTruthy();

  // A filter or a page that matches no member is an empty list, not a server error.
  const userId = ((await (await ctx.get("/api/auth/get-session")).json()) as { user: { id: string } }).user.id;
  const members = async (query: string): Promise<unknown> => {
    const response = await ctx.get(`/api/auth/organization/list-members?organizationId=${orgId}&${query}`);
    expect(response.status(), query).toBe(200);
    return response.json();
  };
  expect(await members(`filterField=userId&filterValue=${userId}`)).toMatchObject({ members: [{ userId }], total: 1 });
  expect(await members("filterField=userId&filterValue=not-a-member")).toEqual({ members: [], total: 0 });
  expect(await members("offset=1")).toEqual({ members: [], total: 1 });

  const del = await ctx.post("/api/auth/organization/delete", { data: { organizationId: orgId } });
  expect(del.ok()).toBeTruthy();
  await ctx.dispose();
});

test("an organization can have a parent and manager members", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const caps = await (await ctx.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const pw = "Podokit3e-Str0ng!pw";
  await ctx.post("/api/auth/sign-up/email", { data: { email: `orgp-${Date.now()}@example.com`, password: pw, name: "Owner" } });

  // A parent org, then a child that points at it.
  const parent = await (await ctx.post("/api/auth/organization/create", { data: { name: "HQ", slug: `hq-${Date.now()}` } })).json();
  const child = await ctx.post("/api/auth/organization/create", {
    data: { name: "Sales", slug: `sales-${Date.now()}`, parentOrganizationId: parent.id },
  });
  expect(child.ok()).toBeTruthy();
  const childId = (await child.json()).id as string;
  const full = await (await ctx.get(`/api/auth/organization/get-full-organization?organizationId=${childId}`)).json();
  expect(full.parentOrganizationId).toBe(parent.id);

  // Add two existing users as managers (role-based → any number).
  const managers: string[] = [];
  for (let i = 0; i < 2; i++) {
    const mCtx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
    const email = `mgr-${Date.now()}-${i}@example.com`;
    await mCtx.post("/api/auth/sign-up/email", { data: { email, password: pw, name: `Mgr${i}` } });
    managers.push((await (await mCtx.get("/api/auth/get-session")).json()).user.id);
    await mCtx.dispose();
  }
  for (const userId of managers) {
    const added = await ctx.post("/api/account/org-member", { data: { userId, organizationId: childId, role: "manager" } });
    expect(added.ok()).toBeTruthy();
  }
  const full2 = await (await ctx.get(`/api/auth/organization/get-full-organization?organizationId=${childId}`)).json();
  const mgrCount = (full2.members ?? []).filter((m: { role: string }) => m.role === "manager").length;
  expect(mgrCount).toBe(2);
  await ctx.dispose();
});

test("the OIDC provider's discovery and endpoints follow its setting", { tag: "@exclusive" }, async ({ playwright }) => {
  // The provider's metadata is answered before endpoint hooks run, so it needs its
  // own check that "off" hides it.
  test.slow();
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const status = (path: string): Promise<number> => admin.get(path).then((r) => r.status());
  const discovery = [
    "/api/auth/.well-known/openid-configuration",
    "/api/auth/.well-known/oauth-authorization-server",
  ];
  const allStatuses = (): Promise<number[]> =>
    Promise.all([...discovery, "/api/auth/oauth2/authorize?client_id=probe"].map(status));

  try {
    expect((await admin.put("/api/account/settings", { data: { oidcProvider: false } })).ok()).toBeTruthy();
    await expect.poll(allStatuses, { timeout: 8000 }).toEqual([404, 404, 404]);
    // The jwt plugin's keys and session tokens are not part of the provider.
    expect(await status("/api/auth/jwks")).toBe(200);

    expect((await admin.put("/api/account/settings", { data: { oidcProvider: true } })).ok()).toBeTruthy();
    await expect.poll(() => Promise.all(discovery.map(status)), { timeout: 8000 }).toEqual([200, 200]);
    const metadata = await (await admin.get(discovery[0]!)).json();
    expect(metadata.authorization_endpoint).toContain("/api/auth/oauth2/authorize");
  } finally {
    expect((await admin.put("/api/account/settings", { data: { oidcProvider: false } })).ok()).toBeTruthy();
  }
  await expect.poll(allStatuses, { timeout: 8000 }).toEqual([404, 404, 404]);
  await admin.dispose();
});

test("only admins can change settings @smoke", async ({ playwright }) => {
  const userCtx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await userCtx.post("/api/auth/sign-in/email", { data: { email: USER.email, password: USER.password } });
  const asUser = await userCtx.put("/api/account/settings", { data: { magicLink: false } });
  expect(asUser.status()).toBe(403);
  await userCtx.dispose();
});

test("disabling a feature blocks its endpoint server-side and re-enabling restores it @smoke", { tag: "@exclusive" }, async ({ playwright }) => {
  test.slow();
  // Uses a fresh admin context (not the shared storageState) so it never rotates
  // the seeded session. Toggles a flag and confirms the feature gate enforces it.
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const caps = await (await admin.get("/api/account/capabilities")).json();
  test.skip(!caps?.magicLink, "magic link not enabled");

  // A disabled feature's endpoint 404s; the gate reads the flag through a short cache.
  const status = (): Promise<number> =>
    admin.post("/api/auth/sign-in/magic-link", { data: { email: "probe@example.com" } }).then((r) => r.status());

  expect((await admin.put("/api/account/settings", { data: { magicLink: false } })).ok()).toBeTruthy();
  await expect.poll(status, { timeout: 8000 }).toBe(404);

  expect((await admin.put("/api/account/settings", { data: { magicLink: true } })).ok()).toBeTruthy();
  await expect.poll(status, { timeout: 8000 }).not.toBe(404);

  await admin.dispose();
});

test("sign-in with a wrong password is rejected", async ({ request }) => {
  const res = await request.post("/api/auth/sign-in/email", {
    headers: origin,
    data: { email: ADMIN.email, password: "definitely-wrong" },
  });
  expect(res.ok()).toBeFalsy();
});

test("ADMIN_EMAILS account has the admin role @smoke", async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await ctx.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const session = await ctx.get("/api/auth/get-session");
  const body = await session.json();
  expect(body?.user?.email).toBe(ADMIN.email);
  expect(body?.user?.role).toBe("admin");
  await ctx.dispose();
});

// An ADMIN_EMAILS address with no account yet, such as a placeholder that was
// never replaced: a sign-up with it must not create an account, let alone an
// approved administrator.
test("a sign-up cannot claim an ADMIN_EMAILS address", async ({ playwright }) => {
  const email = process.env.E2E_UNCLAIMED_ADMIN_EMAIL?.trim().toLowerCase();
  test.skip(!email, "set E2E_UNCLAIMED_ADMIN_EMAIL to an ADMIN_EMAILS address that has no account");
  if (!email) return;
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  // Accounts with exactly this address. A search on the address alone would
  // also match longer addresses that contain it.
  const accountsWithEmail = async (): Promise<string[]> => {
    const found = await admin.get(
      `/api/auth/admin/list-users?searchField=email&searchOperator=contains&searchValue=${encodeURIComponent(email)}`,
    );
    expect(found.ok(), await found.text()).toBeTruthy();
    const { users } = (await found.json()) as { users: { id: string; email: string }[] };
    return users.filter((user) => user.email.toLowerCase() === email).map((user) => user.id);
  };
  const misconfigured =
    `${email} is not reserved: list it in the stack's ADMIN_EMAILS (and restart the API), ` +
    "or unset E2E_UNCLAIMED_ADMIN_EMAIL";
  let created: string[] = [];
  try {
    const signIn = await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
    expect(signIn.ok(), "sign in as the administrator").toBeTruthy();
    // Sign-up is the only way to ask whether an address is reserved, so an
    // address that already has an account cannot be checked at all.
    expect(
      await accountsWithEmail(),
      `${email} already has an account; delete it, or name an ADMIN_EMAILS address that has none (${misconfigured})`,
    ).toEqual([]);

    const password = "Podokit3e-Str0ng!pw";
    const signUp = await ctx.post("/api/auth/sign-up/email", { data: { email, password, name: "Claim" } });
    // An account under this address means the stack does not reserve it. The
    // finally block removes it so it cannot leak into later tests.
    created = await accountsWithEmail();
    expect(created, misconfigured).toEqual([]);
    // Refused, or answered like any sign-up while approval or email verification
    // hides whether an address can register.
    expect([200, 403], await signUp.text()).toContain(signUp.status());
    expect((await ctx.post("/api/auth/sign-in/email", { data: { email, password } })).ok()).toBe(false);
    expect((await (await ctx.get("/api/auth/get-session")).json())?.user ?? null).toBeNull();
  } finally {
    for (const userId of created) {
      const removed = await admin.post("/api/auth/admin/remove-user", { data: { userId } });
      expect(removed.ok(), `remove the account the sign-up created for ${email}`).toBeTruthy();
    }
    await ctx.dispose();
    await admin.dispose();
  }
});

test("admin can list users, a normal user cannot (403)", async ({ playwright }) => {
  const adminCtx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await adminCtx.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  const asAdmin = await adminCtx.get("/api/auth/admin/list-users?limit=5");
  expect(asAdmin.ok()).toBeTruthy();
  await adminCtx.dispose();

  const userCtx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await userCtx.post("/api/auth/sign-in/email", { data: { email: USER.email, password: USER.password } });
  const asUser = await userCtx.get("/api/auth/admin/list-users?limit=5");
  expect(asUser.status()).toBe(403);
  await userCtx.dispose();
});

test("account settings refuse an unknown flag and a body that is not JSON", async ({ playwright }) => {
  // A fresh admin context, so the shared admin session is never rotated.
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } });
  try {
    const before = await (await admin.get("/api/account/capabilities")).json();

    // The known flag keeps its value, so the shared settings stay as they are
    // even when the unknown name is dropped instead of refused.
    const unknown = await admin.put("/api/account/settings", { data: { multiSession: before.multiSession, notAFlag: true } });
    expect(unknown.status()).toBe(400);
    expect((await unknown.json()).error).toMatchObject({ code: "VALIDATION_ERROR", message: "Unknown setting: notAFlag" });

    const malformed = await admin.put("/api/account/settings", {
      headers: { "content-type": "application/json" },
      // A Buffer is sent as it is; Playwright would JSON-encode a string.
      data: Buffer.from('{"broken":'),
    });
    expect(malformed.status()).toBe(400);
    expect((await malformed.json()).error).toMatchObject({ code: "VALIDATION_ERROR", message: "Malformed request body" });
  } finally {
    await admin.dispose();
  }
});
