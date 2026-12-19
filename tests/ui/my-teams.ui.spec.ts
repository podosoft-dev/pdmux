import type { Browser, Page } from "@playwright/test";
import { expect, test } from "../helpers/disposable-users";
import { ready } from "../helpers/hydration";
import { paths } from "../helpers/paths";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";
const headers = { origin: base };

/** A page signed in as a throwaway user, in English. */
async function pageFor(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: base, storageState: { cookies: [], origins: [] } });
  await context.addCookies([{ name: "locale", value: "en", url: base }]);
  const signIn = await context.request.post("/api/auth/sign-in/email", { data: { email, password: PASSWORD }, headers });
  expect(signIn.ok(), await signIn.text()).toBeTruthy();
  return context.newPage();
}

async function post(page: Page, path: string, data: object): Promise<{ id: string }> {
  const res = await page.request.post(path, { data, headers });
  expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function setTeams(page: Page, teams: boolean): Promise<void> {
  const res = await page.request.put("/api/account/settings", { data: { teams }, headers });
  expect(res.ok(), await res.text()).toBeTruthy();
  await expect
    .poll(async () => (await page.request.get("/api/account/teams")).status(), { timeout: 8000 })
    .toBe(teams ? 200 : 404);
}

// admin storageState (project default). Toggles the server-wide teams setting.
test("people without the admin console manage and leave their teams on /teams", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
  test.slow();
  const caps = await (await page.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");

  const stamp = Date.now();
  const lead = { email: `lead-${stamp}@example.com`, name: `Lead ${stamp}` };
  const mate = { email: `mate-with-a-rather-long-address-${stamp}@example.com`, name: `Mate ${stamp}` };
  const orgName = `My teams ${stamp}`;
  const leadId = await disposableUsers.create({ ...lead, password: PASSWORD });
  const mateId = await disposableUsers.create({ ...mate, password: PASSWORD });
  const pages: Page[] = [];
  let organizationId: string | undefined;

  try {
    await setTeams(page, true);
    organizationId = (await post(page, "/api/auth/organization/create", { name: orgName, slug: `my-teams-${stamp}` })).id;
    for (const userId of [leadId, mateId]) {
      await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
    }
    const teamId = (await post(page, "/api/auth/organization/create-team", { name: "Design", organizationId })).id;

    const leadPage = await pageFor(browser, lead.email);
    const matePage = await pageFor(browser, mate.email);
    pages.push(leadPage, matePage);

    // In no team yet: the menu leads to an empty list, and the team looks missing.
    if (paths.accountMenu !== null) {
      await ready(matePage, paths.accountMenu);
      await matePage.getByTestId("account-menu").click();
      await matePage.getByRole("menuitem", { name: "Teams" }).click();
    } else {
      // The app renders no account menu (tests/helpers/app-paths.ts): open the list itself.
      await ready(matePage, "/teams");
    }
    await expect(matePage.getByRole("heading", { name: "Teams", level: 1 })).toBeVisible();
    await expect(matePage.getByText("You are not in a team yet.")).toBeVisible();
    expect((await matePage.goto(`/teams/${teamId}`))?.status()).toBe(404);

    await post(page, "/api/account/team-member", { teamId, userId: leadId });
    const appointed = await page.request.put("/api/account/team-manager", { data: { teamId, userId: leadId, manager: true }, headers });
    expect(appointed.ok(), await appointed.text()).toBeTruthy();

    // The team manager opens the team, adds a member, and may not choose managers.
    await ready(leadPage, "/teams");
    const listed = leadPage.getByRole("row", { name: /Design/ });
    await expect(listed).toContainText(orgName);
    await expect(listed).toContainText("Team manager");
    await listed.getByRole("link", { name: "Design" }).click();
    await expect(leadPage.getByRole("heading", { name: "Design", level: 1 })).toBeVisible();
    await leadPage.getByLabel("Choose an organization member").click();
    await leadPage.getByRole("option", { name: new RegExp(mate.name) }).click();
    await leadPage.getByRole("button", { name: "Add to team" }).click();
    await expect(leadPage.getByText("Member added").first()).toBeVisible();
    const mateRow = leadPage.getByRole("row", { name: new RegExp(mate.name) });
    await expect(mateRow).toContainText(mate.email);
    await mateRow.getByRole("button", { name: `Actions for ${mate.name}` }).click();
    await expect(leadPage.getByRole("menuitem")).toHaveText(["Remove"]);
    await leadPage.keyboard.press("Escape");

    // The member sees the team without controls for other people, and leaves it.
    await ready(matePage, `/teams/${teamId}`);
    await expect(matePage.getByRole("row", { name: new RegExp(lead.name) })).toContainText("Team manager");
    await expect(matePage.getByRole("button", { name: "Add to team" })).toHaveCount(0);
    await expect(matePage.getByRole("button", { name: /^Actions for / })).toHaveCount(1);
    await matePage.getByRole("button", { name: `Actions for ${mate.name}` }).click();
    await matePage.getByRole("menuitem", { name: "Leave team" }).click();
    const confirm = matePage.getByRole("dialog", { name: "Leave Design?" });
    await confirm.getByRole("button", { name: "Leave team" }).click();
    await expect(matePage).toHaveURL(/\/teams$/);
    await expect(matePage.getByText("You are not in a team yet.")).toBeVisible();

    // Removed while the page is open: the API's refusal is named, not shown as a code.
    await leadPage.reload();
    await ready(leadPage, `/teams/${teamId}`);
    const dismissed = await page.request.put("/api/account/team-manager", { data: { teamId, userId: leadId, manager: false }, headers });
    expect(dismissed.ok(), await dismissed.text()).toBeTruthy();
    await leadPage.getByLabel("Choose an organization member").click();
    await leadPage.getByRole("option", { name: new RegExp(mate.name) }).click();
    await leadPage.getByRole("button", { name: "Add to team" }).click();
    await expect(leadPage.getByText("You are not allowed to change this team.").first()).toBeVisible();

    // Teams off: the pages are gone.
    await setTeams(page, false);
    expect((await leadPage.goto("/teams"))?.status()).toBe(404);
    expect((await leadPage.goto(`/teams/${teamId}`))?.status()).toBe(404);
  } finally {
    for (const opened of pages) await opened.context().close();
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await setTeams(page, caps.teams === true);
  }
});

// admin storageState (project default). Toggles the server-wide teams setting.
test("a team fits a phone, and a large organization is searched for new members", { tag: "@exclusive" }, async ({ page }) => {
  test.slow();
  const caps = await (await page.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const stamp = Date.now();
  let organizationId: string | undefined;

  try {
    await setTeams(page, true);
    await page.context().addCookies([{ name: "locale", value: "en", url: base }]);
    organizationId = (await post(page, "/api/auth/organization/create", {
      name: `An organization with a rather long name ${stamp}`,
      slug: `phone-teams-${stamp}`,
    })).id;
    const teamId = (await post(page, "/api/auth/organization/create-team", { name: `Design systems and research ${stamp}`, organizationId })).id;
    const me = (await (await page.request.get("/api/auth/get-session")).json()) as { user: { id: string } };
    await post(page, "/api/account/team-member", { teamId, userId: me.user.id });

    // The API answers with the first people only; the page then offers a search.
    const people = Array.from({ length: 20 }, (_, index) => ({ userId: `user-${index}`, name: `Person ${index}`, email: `person-${index}@example.com` }));
    await page.route("**/api/account/team-candidates?*", async (route) => {
      const search = new URL(route.request().url()).searchParams.get("search");
      await route.fulfill({ json: search ? [{ userId: "found", name: `Found ${search}`, email: "found@example.com" }] : people });
    });

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const path of ["/teams", `/teams/${teamId}`]) {
        await ready(page, path);
        const frame = page.locator('main [data-slot="table-container"]').first();
        await expect(frame.locator('tbody [data-testid="row-details"]').first()).toBeVisible();
        const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
        expect(size.scroll, `${path} at ${width}px scrolls sideways`).toBeLessThanOrEqual(size.client);
        const table = await frame.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        expect(table.scroll, `${path} at ${width}px: the table scrolls sideways`).toBeLessThanOrEqual(table.client);
      }
    }

    await page.getByLabel("Find by name or email").fill("ada");
    await page.keyboard.press("Enter");
    await page.getByLabel("Choose an organization member").click();
    await expect(page.getByRole("option")).toHaveText([/Found ada/]);
  } finally {
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await setTeams(page, caps.teams === true);
  }
});

// admin storageState (project default). Toggles the server-wide teams setting.
test("an accepted invitation leads to a page the person can open", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
  const caps = await (await page.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const stamp = Date.now();
  const email = `invited-${stamp}@example.com`;
  await disposableUsers.create({ email, name: `Invited ${stamp}`, password: PASSWORD });
  let organizationId: string | undefined;
  let guest: Page | undefined;

  try {
    await setTeams(page, true);
    organizationId = (await post(page, "/api/auth/organization/create", { name: `Inviting ${stamp}`, slug: `inviting-${stamp}` })).id;
    const invitation = await post(page, "/api/auth/organization/invite-member", { email, role: "member", organizationId });

    guest = await pageFor(browser, email);
    await ready(guest, `/accept-invitation/${invitation.id}`);
    await expect(guest.getByText("You have joined the organization.")).toBeVisible();
    const next = guest.getByRole("button", { name: "Go to teams" });
    // The invitation page is application-owned: an updated app keeps its own until it ports the new target.
    test.skip((await next.count()) === 0, "the invitation page does not lead to the teams page");
    await next.click();
    await expect(guest.getByRole("heading", { name: "Teams", level: 1 })).toBeVisible();
  } finally {
    await guest?.context().close();
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await setTeams(page, caps.teams === true);
  }
});
