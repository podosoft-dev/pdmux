import { expect, test, type Page } from "@playwright/test";
import adminEnglish from "../../src/lib/i18n/catalogs/admin-dashboard/en.json" with { type: "json" };
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json" with { type: "json" };
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { expectBehind, expectBeside, expectLongTitleFits, hintOf, tall } from "../hint-looks";
import { clipped, shot } from "../workflow-groups-ui/looks";

/** The administrator's pages and the sign-in pages: a card says what its name does not, and the rest is behind one circled i a section. */
const t = {
  agentAuth: english.agentAuth, general: adminEnglish.general, organizations: adminEnglish.organizations,
  auth: { ...adminEnglish.auth, ...english.auth }, users: { ...adminEnglish.users, ...english.users }, settings: { ...adminEnglish.settings, ...english.settings },
};
const { settings: s, users } = t;
/** The tab that is shown: the others stay in the page, hidden. */
const TAB = "main > div > div > [role=tabpanel]:not([hidden])";

async function open(page: Page, query: string): Promise<void> {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/organization/list") return route.fulfill({ json: [{ id: "o1", name: "Acme", slug: "acme", createdAt: "2026-12-01T00:00:00Z" }] });
    if (path === "/api/auth/organization/get-full-organization") return route.fulfill({ json: { id: "o1", name: "Acme", slug: "acme", members: [], invitations: [] } });
    if (path === "/api/auth/admin/list-users") return route.fulfill({ json: { users: [], total: 0 } });
    // The other tabs of the settings read their own things, which are not looked at here.
    return route.fulfill(path.includes("notif") ? { status: 404, json: {} } : { json: [] });
  });
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("part")).not.toBeEmpty();
}
async function signInSettings(page: Page, query = ""): Promise<void> {
  await open(page, `part=settings${query}`);
  await page.getByRole("tab").nth(2).click();
  await expect(page.getByRole("heading", { level: 2 })).toHaveCount(4);
}

test("[TC-PDWEB-511] a section of features has one hint, and a card keeps only the line its name does not say", async ({ page }) => {
  await signInSettings(page);
  for (const [title, about] of [[s.signInTitle, s.signInAbout], [s.securityTitle, s.securityAbout], [s.advancedTitle, s.advancedAbout]] as const) await expectBehind(page, page, title, about);
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByTestId("info-hint")).toHaveCount(3);
  expect(await panel.locator("[data-slot=card] p").allTextContents()).toEqual([s.magicLinkDesc, s.phoneNumberNeeds, s.multiSessionDesc, s.emailVerificationDesc, s.signupApprovalOff, s.require2faDesc, s.teamsNeeds, s.oidcProviderDesc]);
  // The switch that deletes nothing says whose account it is about.
  await expect(panel.getByText(s.accountDeletion, { exact: true })).toBeVisible();
  await expect(panel.locator("[data-slot=card]")).toHaveCount(20);
});

test("[TC-PDWEB-511][TC-PDWEB-512] the windows of the settings open past their hint, say when a change applies, and are read whole", async ({ page }) => {
  await signInSettings(page);
  const panel = page.getByRole("tabpanel");
  const card = (name: string) => panel.locator("[data-slot=card]").filter({ has: page.getByText(name, { exact: true }) });
  for (const [name, title, about] of [[s.socialTitle, s.socialTitle, s.socialAbout], [s.emailVerification, s.smtpTitle, s.smtpAbout]] as const) {
    await card(name).getByRole("button").last().click();
    const window = page.getByRole("dialog", { name: title, exact: true });
    await expect(window).toHaveAccessibleDescription(`${about} ${s.appliesNow}`);
    await expect(window.getByText(s.appliesNow)).toBeVisible();
    await expect(hintOf(window, title)).not.toBeFocused();
    await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
    await expectBehind(page, window, title, about);
    await page.waitForTimeout(250);
    await shot(page, `window-${title === s.smtpTitle ? "smtp" : "social"}`);
    await page.keyboard.press("Escape");
    await expect(window).toHaveCount(0);
  }
});

test("[TC-PDWEB-511][TC-PDWEB-512] the site's settings explain behind a hint, and the name's field is read with it", async ({ page }) => {
  await open(page, "part=settings");
  const { general } = t;
  await expectBehind(page, page, general.infoTitle, general.infoDesc);
  await expectBehind(page, page, general.siteName, general.siteNameHint);
  await expect(page.locator("#site-name")).toHaveAccessibleDescription(general.siteNameHint);
  await expect(page.locator(TAB).getByTestId("info-hint")).toHaveCount(2);
});

test("[TC-PDWEB-540][TC-PDWEB-511][TC-PDWEB-512] an account for one provider only: what it means is behind the hint, what to check is on the page", async ({ page }) => {
  await open(page, "part=users");
  await page.getByRole("button", { name: users.addUser }).click();
  const providers = "Google, GitHub";
  const box = page.getByTestId("create-social-only");
  const label = users.socialOnly.replace("{providers}", providers);
  const about = users.socialOnlyAbout.replaceAll("{providers}", providers);
  await expectBehind(page, page.getByRole("dialog"), label, about);
  await expect(box).not.toBeChecked();
  await expect(box).toHaveAccessibleName(label);
  await expect(box).toHaveAccessibleDescription(about);
  await box.click();
  // That signing in with the provider links to this account is read before the account is made, not only by who asks.
  const check = users.socialOnlyCheck.replaceAll("{providers}", providers);
  expect(check).toContain("links to this account");
  await expect(page.locator("#create-social-only-check")).toHaveText(check);
  await expect(box).toHaveAccessibleDescription(`${about} ${check}`);
  for (const [width, lang, dark] of [[1440, "en", ""], [1440, "ko", "&dark"], [390, "ko", ""], [320, "ko", ""], [320, "en", ""]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await open(page, `part=users&lang=${lang}${dark}`);
    const copy = lang === "ko" ? korean.users : english.users;
    await page.getByRole("button", { name: (lang === "ko" ? adminKorean : adminEnglish).users.addUser }).click();
    await page.getByTestId("create-social-only").click();
    await expect(page.locator("#create-social-only-check")).toHaveText(copy.socialOnlyCheck.replaceAll("{providers}", providers));
    await page.waitForTimeout(250);
    expect(await clipped(page, "[role=dialog]")).toEqual([]);
    await shot(page, `users-create-${width}-${lang}${dark ? "-dark" : ""}`);
  }
});

test("[TC-PDWEB-511][TC-PDWEB-512] the refused agents explain beside the title, and an organization's window is named for a screen reader", async ({ page }) => {
  await open(page, "part=agent-auth");
  await expectBehind(page, page, t.agentAuth.title, t.agentAuth.intro);
  await open(page, "part=organizations");
  await expect(page.getByTestId("info-hint")).toHaveCount(0);
  await page.getByRole("button", { name: t.organizations.manage }).click();
  const window = page.getByRole("dialog");
  await expect(window).toHaveAccessibleDescription(t.organizations.membersDesc);
  await page.waitForTimeout(250);
  await shot(page, "organization-window");
});

test("[TC-PDWEB-511] the sign-in pages say what a person has to do by their fields alone", async ({ page }) => {
  for (const [part, title] of [["login", t.auth.signInTitle], ["signup", t.auth.createTitle]] as const) {
    await open(page, `part=${part}`);
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId("info-hint")).toHaveCount(0);
    await expect(page.locator("[data-slot=card-description]")).toHaveCount(0);
    await shot(page, part);
  }
});

for (const { name, width, height, query } of [
  { name: "1440-en", width: 1440, height: 900, query: "" }, { name: "1440-ko-dark", width: 1440, height: 900, query: "&lang=ko&dark" },
  { name: "390-ko", width: 390, height: 844, query: "&lang=ko" }, { name: "320-en", width: 320, height: 568, query: "" },
]) {
  const touch = width < 600;
  test.describe(name, () => {
    test.use({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
    test(`[TC-PDWEB-513] the hints stand beside their titles and push nothing out, ${name}`, async ({ page }) => {
      const words = query.includes("ko") ? { ...adminKorean.settings, ...korean.settings } : s;
      await open(page, `part=settings${query}`);
      await expectBeside(page, TAB, { touch, count: 2 });
      await tall(page);
      await shot(page, `general-${name}`);
      await page.setViewportSize({ width, height });
      await signInSettings(page, query);
      await expectBeside(page, TAB, { touch, count: 3 });
      expect(await clipped(page, TAB)).toEqual([]);
      await tall(page);
      await shot(page, `sign-in-settings-${name}`);
      await page.setViewportSize({ width, height });
      await page.getByRole("button", { name: words.smtpConfigure, exact: true }).click();
      await page.waitForTimeout(250);
      await expectBeside(page, "[role=dialog]", { touch, count: 1 });
      await shot(page, `smtp-${name}`);
      if (width === 320) await expectLongTitleFits(page, "[role=dialog]");
      await open(page, `part=agent-auth${query}`);
      await expectBeside(page, "main", { touch, count: 1 });
      await shot(page, `agent-auth-${name}`);
    });
  });
}
