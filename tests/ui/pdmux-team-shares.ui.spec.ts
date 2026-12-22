import type { Browser, Page } from "@playwright/test";
import { expect, test } from "../helpers/disposable-users";
import { text } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { openSettings, openUserMenu } from "../helpers/shell";

/**
 * The Sharing tab of a team (`/teams/[id]?tab=sharing`), the Operate confirm, the ways in, and the
 * admin switch. Two members of one team, one of them its manager, each with a personal host.
 * Toggles the server-wide teams setting and the team sharing switch, so it runs alone.
 */
const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";
const headers = { origin: base };

async function pageFor(browser: Browser, email: string, options: { locale?: string; phone?: boolean } = {}): Promise<Page> {
  const context = await browser.newContext({
    baseURL: base,
    storageState: { cookies: [], origins: [] },
    ...(options.phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }),
  });
  await context.addCookies([{ name: "locale", value: options.locale ?? "en", url: base }]);
  const signIn = await context.request.post("/api/auth/sign-in/email", { data: { email, password: PASSWORD }, headers });
  expect(signIn.ok(), await signIn.text()).toBeTruthy();
  return context.newPage();
}

async function post(page: Page, path: string, data: object): Promise<{ id: string }> {
  const res = await page.request.post(path, { data, headers });
  expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function settle(page: Page, data: Record<string, boolean>, check: (caps: Record<string, unknown>) => boolean): Promise<void> {
  const res = await page.request.put("/api/account/settings", { data, headers });
  expect(res.ok(), await res.text()).toBeTruthy();
  await expect.poll(async () => check(await (await page.request.get("/api/account/capabilities")).json()), { timeout: 8000 }).toBe(true);
}

const sharingOn = (caps: Record<string, unknown>): boolean => (caps.appFlags as Record<string, boolean> | undefined)?.teamSharing === true;

function levelPicker(page: Page, name: string) {
  return page.getByRole("combobox", { name: `Level for ${name}` });
}

async function pick(page: Page, name: string, level: string): Promise<void> {
  await levelPicker(page, name).click();
  await page.getByRole("option", { name: level, exact: true }).click();
}

function teamRow(page: Page, name: string) {
  return page.getByTestId("team-shares-team").getByRole("row", { name: new RegExp(name) });
}

test.describe("team sharing screens", () => {
  test.describe.configure({ mode: "serial" });

  test("[TC-PDTEAM-145] [TC-PDTEAM-146] [TC-PDTEAM-147] only managers change membership and only within their organization", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
    test.slow();
    const caps = await (await page.request.get("/api/account/capabilities")).json();
    test.skip(!caps?.organization, "organizations not enabled");
    const stamp = Date.now();
    const create = async (role: string) => {
      const email = `members-${role.toLowerCase()}-${stamp}@example.com`;
      const name = `${role} ${stamp}`;
      return { email, name, id: await disposableUsers.create({ name, email, password: PASSWORD }) };
    };
    const lead = await create("Lead");
    const mate = await create("Mate");
    const candidate = await create("Candidate");
    const outside = await create("Outside");
    const pages: Page[] = [];
    let organizationId: string | undefined;
    try {
      await settle(page, { teams: true, teamSharing: true }, (c) => c.teams === true && sharingOn(c));
      organizationId = (await post(page, "/api/auth/organization/create", { name: `Members ${stamp}`, slug: `members-${stamp}` })).id;
      for (const { id: userId } of [lead, mate, candidate]) await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
      const teamId = (await post(page, "/api/auth/organization/create-team", { name: `Review ${stamp}`, organizationId })).id;
      for (const { id: userId } of [lead, mate]) await post(page, "/api/account/team-member", { teamId, userId });
      const appointed = await page.request.put("/api/account/team-manager", { data: { teamId, userId: lead.id, manager: true }, headers });
      expect(appointed.ok(), await appointed.text()).toBeTruthy();
      const manager = await pageFor(browser, lead.email);
      pages.push(manager);
      const member = await pageFor(browser, mate.email);
      pages.push(member);
      const joining = await pageFor(browser, candidate.email);
      pages.push(joining);
      const access = async () => (await joining.request.get(`/api/shares?teamId=${teamId}`)).status();
      const add = async (actor: Page, userId: string) => actor.request.post("/api/account/team-member", { data: { teamId, userId }, headers });
      await ready(member, `/teams/${teamId}`);
      await expect(member.getByRole("row", { name: new RegExp(lead.name) })).toBeVisible();
      await expect(member.getByRole("button", { name: "Add to team" })).toHaveCount(0);
      await expect(member.getByRole("button", { name: `Actions for ${lead.name}` })).toHaveCount(0);
      expect((await add(member, candidate.id)).status()).toBe(403);
      expect((await add(manager, outside.id)).status()).toBe(400);
      expect(await access()).toBe(404);

      await ready(manager, `/teams/${teamId}`);
      await manager.getByLabel("Choose an organization member").click();
      await manager.getByRole("option", { name: new RegExp(candidate.name) }).click();
      await manager.getByRole("button", { name: "Add to team" }).click();
      const row = manager.getByRole("row", { name: new RegExp(candidate.name) });
      await expect(row).toContainText(candidate.email);
      await expect.poll(access).toBe(200);
      expect((await member.request.delete(`/api/account/team-member?teamId=${teamId}&userId=${candidate.id}`, { headers })).status()).toBe(403);
      await row.getByRole("button", { name: `Actions for ${candidate.name}` }).click();
      await manager.getByRole("menuitem", { name: "Remove", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect.poll(access).toBe(404);
    } finally {
      for (const opened of pages) await opened.context().close();
      if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
      await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: caps.appFlags?.teamSharing === true }, headers });
    }
  });

  // admin storageState (project default). Toggles the teams setting and the team sharing switch.
  test("[TC-PDTEAM-148] [TC-PDTEAM-149] [TC-PDTEAM-150] [TC-PDTEAM-151] [TC-PDTEAM-152] [TC-PDTEAM-153] [TC-PDTEAM-154] [TC-PDTEAM-155] [TC-PDTEAM-157] [TC-PDTEAM-158] [TC-PDTEAM-159] [TC-PDTEAM-161] [TC-PDTEAM-162] [TC-PDTEAM-163] [TC-PDTEAM-164] [TC-PDTEAM-001] a team shares, confirms Operate, and is reached from the settings and the account menu", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
    test.slow();
    const caps = await (await page.request.get("/api/account/capabilities")).json();
    test.skip(!caps?.organization, "organizations not enabled");
    const stamp = Date.now();
    const lead = { email: `share-lead-${stamp}@example.com`, name: `Lead ${stamp}` };
    const mate = { email: `share-mate-${stamp}@example.com`, name: `Mate ${stamp}` };
    const outsider = { email: `share-out-${stamp}@example.com`, name: `Out ${stamp}` };
    const leadId = await disposableUsers.create({ ...lead, password: PASSWORD });
    const mateId = await disposableUsers.create({ ...mate, password: PASSWORD });
    const outsiderId = await disposableUsers.create({ ...outsider, password: PASSWORD });
    const pages: Page[] = [];
    let organizationId: string | undefined;

    try {
      // [TC-PDTEAM-001] The admin switch row is there and shows the server's value.
      await settle(page, { teams: true, teamSharing: false }, (c) => c.teams === true && !sharingOn(c));
      await ready(page, "/admin/settings");
      await page.getByRole("tab", { name: "Application" }).click();
      const row = page.locator('[data-app-flag="teamSharing"]');
      await expect(row).toContainText("Team sharing");
      await expect(row.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      await row.getByRole("switch").click();
      await expect(row.getByRole("switch")).toHaveAttribute("aria-checked", "true");
      await expect.poll(async () => sharingOn(await (await page.request.get("/api/account/capabilities")).json()), { timeout: 8000 }).toBe(true);

      organizationId = (await post(page, "/api/auth/organization/create", { name: `Sharing ${stamp}`, slug: `sharing-${stamp}` })).id;
      for (const userId of [leadId, mateId, outsiderId]) await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
      const teamName = `Ops ${stamp}`;
      const teamId = (await post(page, "/api/auth/organization/create-team", { name: teamName, organizationId })).id;
      for (const userId of [leadId, mateId]) await post(page, "/api/account/team-member", { teamId, userId });
      const appointed = await page.request.put("/api/account/team-manager", { data: { teamId, userId: leadId, manager: true }, headers });
      expect(appointed.ok(), await appointed.text()).toBeTruthy();

      const leadPage = await pageFor(browser, lead.email);
      const matePage = await pageFor(browser, mate.email);
      const outsiderPage = await pageFor(browser, outsider.email);
      pages.push(leadPage, matePage, outsiderPage);
      const leadHost = `lead-host-${stamp}`;
      const mateHost = `mate-host-${stamp}`;
      const leadHostId = (await post(leadPage, "/api/hosts", { label: leadHost })).id;
      const mateHostId = (await post(matePage, "/api/hosts", { label: mateHost })).id;

      // [TC-PDTEAM-155] Someone outside the team meets the missing-team page.
      expect((await outsiderPage.goto(`/teams/${teamId}?tab=sharing`))?.status()).toBe(404);

      // [TC-PDTEAM-148] The tab sits beside the members.
      await ready(leadPage, `/teams/${teamId}`);
      await expect(leadPage.getByRole("tab", { name: "Members" })).toHaveAttribute("data-state", "active");
      await leadPage.getByRole("tab", { name: "Sharing" }).click();
      await expect(leadPage).toHaveURL(/\?tab=sharing$/);
      // What a manager may do with the shares is behind the circled i of the section's title.
      await leadPage.getByTestId("team-shares-team").getByRole("button", { name: "Help: Shared with this team", exact: true }).click();
      await expect(leadPage.getByTestId("info-hint-content")).toContainText("As a team manager you can stop any share here.");
      await leadPage.keyboard.press("Escape");

      // [TC-PDTEAM-150] My host is listed, not shared; the other member's host is not mine to share.
      await expect(levelPicker(leadPage, leadHost)).toHaveText("Not shared");
      await expect(levelPicker(leadPage, mateHost)).toHaveCount(0);
      await expect(leadPage.getByTestId("team-shares-team")).toContainText("Nothing is shared with this team yet.");

      // [TC-PDTEAM-162] [TC-PDTEAM-151] View saves without asking.
      await pick(leadPage, leadHost, "View");
      await expect(leadPage.getByTestId("share-operate-confirm")).toHaveCount(0);
      await expect(teamRow(leadPage, leadHost)).toContainText("View");
      await expect(teamRow(leadPage, leadHost)).toContainText(lead.name);
      await expect(levelPicker(leadPage, leadHost)).toHaveText("View");

      // [TC-PDTEAM-159] [TC-PDTEAM-157] Operate asks first; the confirm holds no table.
      await pick(leadPage, leadHost, "Operate");
      const confirm = leadPage.getByTestId("share-operate-confirm");
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText(`Give ${teamName} the shell of ${leadHost}?`);
      await expect(confirm).toContainText("as the OS account it runs as");
      await expect(confirm.locator("table")).toHaveCount(0);
      await expect(leadPage.locator("[data-pdmux-popup]")).toHaveCount(1);

      // [TC-PDTEAM-161] Cancel saves nothing and shows the saved level again.
      await leadPage.getByTestId("share-operate-cancel").click();
      await expect(confirm).toHaveCount(0);
      await expect(levelPicker(leadPage, leadHost)).toHaveText("View");
      await expect(teamRow(leadPage, leadHost)).toContainText("View");
      const saved = (await (await leadPage.request.get("/api/shares/mine")).json()) as { shares: { level: string }[] };
      expect(saved.shares.map((s) => s.level)).toEqual(["view"]);

      // [TC-PDTEAM-163] It asks again, and confirming saves Operate.
      await pick(leadPage, leadHost, "Operate");
      await expect(confirm).toBeVisible();
      await leadPage.getByTestId("share-operate-accept").click();
      await expect(confirm).toHaveCount(0);
      await expect(teamRow(leadPage, leadHost)).toContainText("Operate");
      await expect(levelPicker(leadPage, leadHost)).toHaveText("Operate");

      // [TC-PDTEAM-164] Without the confirmation the server refuses and nothing is written.
      const unconfirmed = await matePage.request.post("/api/shares", { data: { resourceType: "host", hostId: mateHostId, teamId, level: "operate" }, headers });
      expect(unconfirmed.status()).toBe(400);
      expect(((await unconfirmed.json()) as { error: { code: string } }).error.code).toBe("SHARE_CONFIRMATION_REQUIRED");
      expect(((await (await matePage.request.get("/api/shares/mine")).json()) as { shares: unknown[] }).shares).toHaveLength(0);

      // [TC-PDTEAM-152] [TC-PDTEAM-153] The manager may stop the member's share, and change nothing of it.
      const mateShare = await post(matePage, "/api/shares", { resourceType: "host", hostId: mateHostId, teamId, level: "view" });
      const relevelled = await leadPage.request.patch(`/api/shares/${mateShare.id}`, { data: { level: "operate", confirmOperate: true }, headers });
      expect(((await relevelled.json()) as { error: { code: string } }).error.code).toBe("SHARE_OWNER_ONLY");
      const borrowed = await leadPage.request.post("/api/shares", { data: { resourceType: "host", hostId: mateHostId, teamId, level: "view" }, headers });
      expect(borrowed.ok()).toBe(false);
      await leadPage.reload();
      await expect(teamRow(leadPage, mateHost)).toContainText(mate.name);
      await expect(levelPicker(leadPage, mateHost)).toHaveCount(0);

      // [TC-PDTEAM-152] The member has no Stop sharing on the manager's share, and the API agrees.
      await ready(matePage, `/teams/${teamId}?tab=sharing`);
      await expect(teamRow(matePage, leadHost)).toContainText("Operate");
      await expect(teamRow(matePage, leadHost).getByTestId("team-share-revoke")).toHaveCount(0);
      await expect(teamRow(matePage, mateHost).getByTestId("team-share-revoke")).toHaveCount(1);
      const leadShareId = ((await (await leadPage.request.get("/api/shares/mine")).json()) as { shares: { id: string }[] }).shares[0]!.id;
      const stolen = await matePage.request.delete(`/api/shares/${leadShareId}`, { headers });
      expect(((await stolen.json()) as { error: { code: string } }).error.code).toBe("SHARE_OWNER_ONLY");

      await teamRow(leadPage, mateHost).getByTestId("team-share-revoke").click();
      const revoke = leadPage.getByTestId("share-revoke-confirm");
      await expect(revoke).toContainText(`Stop sharing ${mateHost}?`);
      await leadPage.getByTestId("share-revoke-accept").click();
      await expect(teamRow(leadPage, mateHost)).toHaveCount(0);

      // [TC-PDTEAM-151] Not shared stops sharing my own.
      await pick(leadPage, leadHost, "Not shared");
      await expect(leadPage.getByTestId("team-shares-team")).toContainText("Nothing is shared with this team yet.");

      // [TC-PDTEAM-158] Korean copy, no codes.
      const korean = await pageFor(browser, lead.email, { locale: "ko" });
      pages.push(korean);
      await ready(korean, `/teams/${teamId}?tab=sharing`);
      await expect(korean.getByRole("tab", { name: text("ko", "teamShares.tab") })).toHaveAttribute("data-state", "active");
      await expect(korean.getByTestId("team-shares")).toContainText(text("ko", "teamShares.teamTitle"));
      await korean.getByRole("combobox", { name: text("ko", "teamShares.levelFor", { name: leadHost }) }).click();
      await korean.getByRole("option", { name: text("ko", "teamShares.levels.operate"), exact: true }).click();
      await expect(korean.getByTestId("share-operate-confirm")).toContainText(text("ko", "teamShares.operateTitle", { team: teamName, name: leadHost }));
      await korean.getByTestId("share-operate-cancel").click();
      await expect(korean.getByTestId("team-shares")).not.toContainText(/[A-Z]+_[A-Z_]{3,}/);

      // [TC-PDTEAM-154] The account menu leads to the teams; the settings window holds settings only (no Teams tab).
      await ready(leadPage, "/terminals");
      await openSettings(leadPage, "general");
      await expect(leadPage.getByTestId("settings-tab-teams")).toHaveCount(0);
      await leadPage.keyboard.press("Escape");
      await openUserMenu(leadPage);
      await leadPage.getByTestId("shell-user-teams").click();
      await expect(leadPage).toHaveURL(/\/teams$/);

      // [TC-PDTEAM-148] Switch off: no tab, the members as before.
      await settle(page, { teamSharing: false }, (c) => !sharingOn(c));
      await ready(leadPage, `/teams/${teamId}?tab=sharing`);
      await expect(leadPage.getByRole("tab", { name: "Sharing" })).toHaveCount(0);
      await expect(leadPage.getByTestId("team-shares")).toHaveCount(0);
      await expect(leadPage.getByRole("row", { name: new RegExp(mate.name) })).toBeVisible();
      void leadHostId;
    } finally {
      for (const opened of pages) await opened.context().close();
      if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
      await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: caps.appFlags?.teamSharing === true }, headers });
    }
  });

  // admin storageState (project default). Toggles the teams setting and the team sharing switch.
  test("[TC-PDTEAM-156] [TC-PDTEAM-165] the Sharing tab and the Operate confirm fit a phone", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
    test.slow();
    const caps = await (await page.request.get("/api/account/capabilities")).json();
    test.skip(!caps?.organization, "organizations not enabled");
    const stamp = Date.now();
    const owner = { email: `share-phone-${stamp}@example.com`, name: `Phone owner with a rather long name ${stamp}` };
    const ownerId = await disposableUsers.create({ ...owner, password: PASSWORD });
    let organizationId: string | undefined;
    let phone: Page | undefined;

    try {
      await settle(page, { teams: true, teamSharing: true }, (c) => c.teams === true && sharingOn(c));
      organizationId = (await post(page, "/api/auth/organization/create", { name: `Phone sharing ${stamp}`, slug: `phone-sharing-${stamp}` })).id;
      await post(page, "/api/account/org-member", { organizationId, userId: ownerId, role: "member" });
      const teamName = `Infrastructure and operations ${stamp}`;
      const teamId = (await post(page, "/api/auth/organization/create-team", { name: teamName, organizationId })).id;
      await post(page, "/api/account/team-member", { teamId, userId: ownerId });

      phone = await pageFor(browser, owner.email, { phone: true });
      const host = `a-build-machine-with-a-long-name-${stamp}`;
      await post(phone, "/api/hosts", { label: host });
      await post(phone, "/api/shares", { resourceType: "host", hostId: (await (await phone.request.get("/api/shares/resources")).json()).hosts[0].id, teamId, level: "view" });

      await ready(phone, `/teams/${teamId}?tab=sharing`);
      const shares = phone.getByTestId("team-shares");
      await expect(levelPicker(phone, host)).toBeVisible();
      // Nothing wider than the screen.
      const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      for (const target of [levelPicker(phone, host), shares.getByTestId("team-share-revoke").first(), phone.getByRole("tab", { name: "Sharing" })]) {
        const box = await target.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }

      await pick(phone, host, "Operate");
      const confirm = phone.getByTestId("share-operate-confirm");
      await expect(confirm).toBeVisible();
      const fit = await confirm.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const cut = [...element.querySelectorAll("p, h2")].some((node) => node.scrollWidth > node.clientWidth + 1);
        return { left: rect.left, right: rect.right, width: window.innerWidth, cut };
      });
      expect(fit.left).toBeGreaterThanOrEqual(0);
      expect(fit.right).toBeLessThanOrEqual(fit.width);
      expect(fit.cut).toBe(false);
      for (const id of ["share-operate-cancel", "share-operate-accept"]) {
        const box = await phone.getByTestId(id).boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      await phone.screenshot({ path: test.info().outputPath("phone-operate-confirm.png") });
      await phone.getByTestId("share-operate-cancel").click();
      await phone.screenshot({ path: test.info().outputPath("phone-sharing-tab.png"), fullPage: true });
    } finally {
      await phone?.context().close();
      if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
      await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: caps.appFlags?.teamSharing === true }, headers });
    }
  });
});
