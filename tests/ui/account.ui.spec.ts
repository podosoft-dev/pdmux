import { expect, test } from "../helpers/disposable-users";
import { ready } from "../helpers/hydration";
import { objectStorageProblem } from "../helpers/object-storage";
import { ADMIN, userState } from "../helpers/accounts";
import { paths } from "../helpers/paths";
import { inEveryLanguage } from "../helpers/words";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURWYzmf///129H+IAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gcVCSUTzXBDTwAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wNy0yMVQwOTozNzoxOSswMDowMOuehLIAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDctMjFUMDk6Mzc6MTkrMDA6MDCawzwOAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA3LTIxVDA5OjM3OjE5KzAwOjAwzdYd0QAAAAtJREFUCNdjYAABAAAGAAFm9MlsAAAAAElFTkSuQmCC",
  "base64",
);
const TOO_WIDE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAACAEAAAABAQMAAACfGLePAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURWYzmf///129H+IAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gcVCScoTk3I6QAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wNy0yMVQwOTozOTo0MCswMDowMCgv/7YAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDctMjFUMDk6Mzk6NDArMDA6MDBZckcKAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA3LTIxVDA5OjM5OjQwKzAwOjAwDmdm1QAAAAxJREFUGNNjYBjpAAABAgABRf+HpwAAAABJRU5ErkJggg==",
  "base64",
);

// admin storageState (project default)
test("account opens on the profile section @smoke", async ({ page }) => {
  await ready(page, "/admin/account");
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
  await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveValue(ADMIN.email);
  // save is enabled only once the name changes
  await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await page.getByLabel("Name", { exact: true }).fill(`Admin Preview ${Date.now()}`);
  await expect(page.getByRole("button", { name: "Save changes" })).toBeEnabled();
});

test("protected app routes do not inherit the admin shell @smoke", async ({ page }) => {
  await ready(page, "/accept-invitation/not-a-real-invitation");
  await expect(page.getByText("Organization invitation", { exact: true })).toBeVisible();
  await expect(page.getByTestId("sidebar-brand")).toHaveCount(0);

  await ready(page, "/admin");
  await expect(page.getByTestId("sidebar-brand")).toBeVisible();
});

test("account displays profile image limits and updates every avatar", { tag: "@exclusive" }, async ({ page }) => {
  const storage = await objectStorageProblem(page.request);
  test.skip(storage !== null, storage ?? "");
  await ready(page, "/account");
  await page.request.delete("/api/account/profile-image");
  await ready(page, "/account");
  await expect(page.getByTestId("profile-image-hint")).toContainText(/PNG, JPEG, (?:or )?WebP/);
  await expect(page.getByTestId("profile-image-hint")).toContainText(/2 ?MB/);
  await expect(page.getByTestId("profile-image-hint")).toContainText(/2048 × 2048 ?px/);

  await page.locator("#profile-image").setInputFiles({
    name: "avatar.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  await expect(page.getByText(inEveryLanguage("account.profileImageUpdated"))).toBeVisible();
  await expect(page.getByTestId("profile-image-preview").locator("img")).toBeVisible();

  if (paths.accountMenu !== null) {
    await ready(page, paths.accountMenu);
    await expect(page.getByTestId("account-menu").locator("img")).toBeVisible();
  }
  await ready(page, "/admin");
  await expect(page.getByTestId("sidebar-user-menu").locator("img")).toBeVisible();

  await ready(page, "/account");
  await page.getByRole("button", { name: inEveryLanguage("account.profileImageRemove") }).click();
  await expect(page.getByText(inEveryLanguage("account.profileImageRemoved"))).toBeVisible();
  await expect(page.getByTestId("profile-image-preview").locator("img")).toHaveCount(0);
  await expect(page.getByRole("button", { name: inEveryLanguage("account.profileImageUpload") })).toBeVisible();
});

// The profile image picker is a visually hidden file input opened by a button.
// shadcn's file Input adds `w-full`, which outweighs `sr-only`: the absolutely
// positioned input then spans the viewport and the page scrolls sideways. Signed
// in as a member: the page header is the application's own, and an
// administrator's carries one more button.
test.describe("signed in as a member", () => {
  test.use({ storageState: userState });

  for (const width of [1440, 320]) {
    test(`account page does not scroll sideways at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await ready(page, "/account");
      await expect(page.locator("#profile-image")).toBeAttached();
      const viewport = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
      }));
      expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
      const input = await page.locator("#profile-image").evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      });
      expect(input.width).toBeLessThanOrEqual(1);
      expect(input.left).toBeGreaterThanOrEqual(-1);
      expect(input.right).toBeLessThanOrEqual(viewport.innerWidth);
    });
  }
});

test("account rejects invalid profile images before upload", async ({ page }) => {
  await ready(page, "/admin/account");
  await page.locator("#profile-image").setInputFiles({
    name: "avatar.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("not an image"),
  });
  await expect(page.getByText(inEveryLanguage("account.profileImageTypeInvalid"))).toBeVisible();

  await page.locator("#profile-image").setInputFiles({
    name: "wide.png",
    mimeType: "image/png",
    buffer: TOO_WIDE_PNG,
  });
  await expect(page.getByText(inEveryLanguage("account.profileImageDimensionsInvalid"))).toBeVisible();
});

test("account exposes a change-email action when the address is edited", async ({ page }) => {
  await ready(page, "/admin/account");
  const email = page.getByLabel("Email");
  await expect(email).toHaveValue(ADMIN.email);
  // no action until the address actually changes
  await expect(page.getByRole("button", { name: "Change email" })).toHaveCount(0);
  await email.fill(`changed.${ADMIN.email}`);
  await expect(page.getByRole("button", { name: "Change email" })).toBeVisible();
  // revert without submitting — don't mutate the shared admin session
  await email.fill(ADMIN.email);
  await expect(page.getByRole("button", { name: "Change email" })).toHaveCount(0);
});

test("account shows a username field when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  const username = page.getByLabel("Username", { exact: true });
  test.skip((await username.count()) === 0, "username not enabled");
  await expect(username).toBeVisible();
});

test("account can create and revoke an API key when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  const nav = page.getByRole("button", { name: "API keys" });
  test.skip((await nav.count()) === 0, "api keys not enabled");
  await nav.click();
  const name = `ui-${Date.now()}`;
  await page.getByLabel("Name", { exact: true }).fill(name);
  // An administrator may give a key any of the three access tiers.
  await page.getByTestId("api-key-tier").click();
  await expect(page.getByRole("option")).toHaveText(["Read only", "Read and write", "Administrator"]);
  await page.getByRole("option", { name: "Read and write" }).click();
  await expect(page.getByTestId("api-key-tier")).toHaveText("Read and write");
  await page.getByRole("button", { name: "Create key" }).click();
  // the full key is shown once in a dialog
  await expect(page.getByText("API key created")).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  // it now appears in the list with its access; revoke it to clean up
  const row = page.getByRole("row", { name: new RegExp(name) });
  await expect(row).toBeVisible();
  await expect(row.getByText("Read and write")).toBeVisible();
  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Key revoked")).toBeVisible();
});

test("account shows which organization an API key is limited to", async ({ browser, baseURL, disposableUsers }) => {
  const email = `key-ui-${Date.now()}@example.com`;
  const password = "Podokit3e-Str0ng!pw";
  await disposableUsers.create({ email, password });
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  // The labels below are English, whatever language the app opens in.
  await context.addCookies([{ name: "locale", value: "en", url: baseURL ?? "http://localhost:5001" }]);
  const headers = { origin: baseURL ?? "" };
  const signedIn = await context.request.post("/api/auth/sign-in/email", { data: { email, password }, headers });
  expect(signedIn.ok(), await signedIn.text()).toBeTruthy();
  const page = await context.newPage();
  const caps = await (await context.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.apiKey || !caps?.organization, "api keys or organizations not enabled");
  const createKey = async (name: string): Promise<void> => {
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByRole("button", { name: "Create key" }).click();
    await page.getByRole("button", { name: "Done" }).click();
  };
  const openKeys = async (): Promise<void> => {
    await ready(page, "/account");
    await page.getByRole("button", { name: "API keys" }).click();
  };

  // No active organization: no limit, and nothing is said about one.
  await openKeys();
  await createKey("anywhere");
  // The cell is found by its data attribute: an app may rename "Any" in its catalogue.
  const anywhere = page.getByRole("row", { name: /anywhere/ }).getByTestId("api-key-organization-cell");
  await expect(anywhere).toHaveAttribute("data-organization", "any");
  await expect(anywhere, "the cell says so in words").toHaveText(/\S/);
  await expect(page.getByTestId("api-key-organization")).toHaveCount(0);

  const name = `Keys ${Date.now()}`;
  const created = await context.request.post("/api/auth/organization/create", { data: { name, slug: `keys-ui-${Date.now()}` }, headers });
  expect(created.ok(), await created.text()).toBeTruthy();
  const organizationId = (await created.json()).id as string;
  try {
    await openKeys();
    await expect(page.getByTestId("api-key-organization")).toHaveText(`This key will work only in ${name}.`);
    await createKey("confined");
    const confined = page.getByRole("row", { name: /confined/ }).getByTestId("api-key-organization-cell");
    await expect(confined).toHaveAttribute("data-organization", organizationId);
    await expect(confined).toHaveText(name);
  } finally {
    await context.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await context.close();
  }
});

test("account can register and remove a passkey when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  await page.getByRole("button", { name: "Security" }).click();
  const addBtn = page.getByRole("button", { name: "Add passkey" });
  test.skip((await addBtn.count()) === 0, "passkeys not enabled");
  // A virtual authenticator lets the WebAuthn ceremony resolve without hardware.
  const client = await page.context().newCDPSession(page);
  await client.send("WebAuthn.enable");
  await client.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const pkName = `pk-${Date.now()}`;
  await page.getByLabel("Name", { exact: true }).fill(pkName);
  await addBtn.click();
  await expect(page.getByText("Passkey added")).toBeVisible();
  const row = page.getByRole("row", { name: new RegExp(pkName) });
  await expect(row).toBeVisible();
  // remove it so the shared admin account keeps no leftover credential
  await row.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Passkey removed")).toBeVisible();
});

test("account shows a phone field when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  const phone = page.getByLabel("Phone number", { exact: true });
  test.skip((await phone.count()) === 0, "phone number not enabled");
  await expect(phone).toBeVisible();
});

test("admin can update their profile name", { tag: "@exclusive" }, async ({ page }) => {
  await ready(page, "/admin/account");
  const name = page.getByLabel("Name", { exact: true });
  await name.fill(`Admin Updated ${Date.now()}`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Profile updated")).toBeVisible();
  await ready(page, "/admin/account");
  const refreshedName = page.getByLabel("Name", { exact: true });
  await refreshedName.fill(ADMIN.name);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Profile updated")).toBeVisible();
});

test("account security and sessions sub-navigation", async ({ page }) => {
  await ready(page, "/admin/account");
  await page.getByRole("button", { name: "Security" }).click();
  await expect(page.getByLabel("Current password")).toBeVisible();
  // `exact` because "Confirm new password" also contains "New password".
  await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Confirm new password")).toBeVisible();
  await page.getByRole("button", { name: "Sessions" }).click();
  await expect(page.getByText("Active sessions")).toBeVisible();
  await expect(page.getByText("Current", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out other sessions" })).toBeVisible();
});

/**
 * ⚠ THE SUITE ALWAYS SIGNS IN FIRST, WHICH IS WHY THIS NEEDED A MOCK.
 *
 * The sessions list keeps better-auth's freshness rule, and `session.freshAge`
 * defaults to 24 hours, so `GET /api/account/sessions` returns 403
 * `SESSION_NOT_FRESH` to anyone who signed in yesterday. The seeded session is
 * minutes old, so the test above passes for every run while the screen is broken for
 * real users — the tab showed an empty table under an untranslated "Session is not
 * fresh" toast. Forcing the response is the only way to reach the state the suite's
 * own setup prevents.
 */
test("sessions tab explains a session that is too old to list them", async ({ page }) => {
  await page.route("**/api/account/sessions?*", (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({
        success: false,
        error: { code: "SESSION_NOT_FRESH", message: "Session is not fresh", statusCode: 403 },
      }),
    }),
  );

  await ready(page, "/admin/account");
  await page.getByRole("button", { name: "Sessions" }).click();

  const panel = page.getByTestId("sessions-stale");
  await expect(panel).toBeVisible();
  // The raw upstream string must not be what a person reads.
  await expect(page.getByText("Session is not fresh")).toHaveCount(0);
  // And the one action that satisfies the rule is offered rather than described.
  await expect(page.getByTestId("sessions-stale-signin")).toBeVisible();
  // Revoking is meaningless while the list is withheld, so it is not offered either.
  await expect(page.getByRole("button", { name: "Sign out other sessions" })).toBeDisabled();
});

// Changing a password is the one form here whose mistake is silent: the change
// succeeds, and the person finds out at the next sign-in with a password they
// cannot reproduce.
test("changing a password refuses a mistyped confirmation", async ({ page }) => {
  await ready(page, "/admin/account");
  await page.getByRole("button", { name: "Security" }).click();
  await page.getByLabel("Current password").fill(ADMIN.password);
  await page.getByLabel("New password", { exact: true }).fill("Podokit3e-N3wStr0ng!pw");
  await page.getByLabel("Confirm new password").fill("Podokit3e-N3wStr0ng!pwX");
  // The control: the message must not already be on screen, or this test would pass
  // against a form that shows it unconditionally.
  await expect(page.getByText("Passwords do not match")).toBeHidden();
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(page.getByText("Passwords do not match")).toBeVisible();
});

test("account nav shows the core sections", async ({ page }) => {
  await ready(page, "/admin/account");
  await expect(page.getByRole("button", { name: "Profile", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Security" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sessions" })).toBeVisible();
});

test("connected account unlink uses the local account row id @smoke", { tag: "@exclusive" }, async ({ page }) => {
  test.slow();
  const provider = "google";
  let unlinkBody: unknown;
  await page.route("**/api/auth/list-accounts", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { id: "local-account-id", providerId: provider, accountId: "provider-subject" },
      ]),
    }),
  );
  await page.route("**/api/auth/unlink-account", async (route) => {
    unlinkBody = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  try {
    const enabled = await page.request.put("/api/account/auth-config", {
      data: {
        social: {
          [provider]: {
            enabled: true,
            clientId: "podokit",
            clientSecret: "podokit",
          },
        },
      },
    });
    expect(enabled.ok()).toBeTruthy();
    await expect
      .poll(async () => {
        const response = await page.request.get("/api/account/capabilities");
        const body = (await response.json()) as { providers?: string[] };
        return body.providers ?? [];
      }, { timeout: 8_000 })
      .toContain(provider);

    await ready(page, "/admin/account");
    await page.getByRole("button", { name: "Connected", exact: true }).click();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();

    await expect.poll(() => unlinkBody).toEqual({ accountId: "local-account-id" });
    await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  } finally {
    await page.request.put("/api/account/auth-config", {
      data: { social: { [provider]: { enabled: false } } },
    });
  }
});

test("two-factor setup shows a scannable QR code when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  await page.getByRole("button", { name: "Security" }).click();
  const heading = page.getByText("Two-factor authentication");
  test.skip((await heading.count()) === 0, "two-factor not enabled");
  await expect(page.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
  // Start setup (password + Enable) and confirm the QR renders. Stop before
  // verifying so 2FA stays inactive and the shared admin session keeps working.
  await page.locator("#tf-on-pw").fill(ADMIN.password);
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await expect(page.getByRole("img", { name: "TOTP QR code" })).toBeVisible();
});

test("danger zone offers account deletion when enabled", async ({ page }) => {
  await ready(page, "/admin/account");
  const danger = page.getByRole("button", { name: "Danger zone" });
  test.skip((await danger.count()) === 0, "account deletion not enabled");
  await danger.click();
  await expect(page.getByRole("button", { name: "Delete account" })).toBeVisible();
});
