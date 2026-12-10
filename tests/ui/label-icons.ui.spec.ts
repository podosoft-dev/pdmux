import { expect, test, type Locator } from "@playwright/test";
import { ready } from "../helpers/hydration";

// admin storageState (project default)

/** The decorative icon before a label: drawn at its size, and hidden from assistive technology. */
async function expectLabelIcon(target: Locator, size: "page" | "section" | "inline", pixels: number): Promise<void> {
  const icon = target.locator(`svg[data-label-icon="${size}"]`).first();
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute("aria-hidden", "true");
  const box = await icon.boundingBox();
  expect(box?.width).toBeCloseTo(pixels, 0);
  expect(box?.height).toBeCloseTo(pixels, 0);
}

/** The icon adds nothing to the accessible name: the label's words are the whole name. */
async function expectNameIsText(target: Locator): Promise<void> {
  const text = (await target.innerText()).replace(/\s+/g, " ").trim();
  expect(text.length).toBeGreaterThan(0);
  await expect(target).toHaveAccessibleName(text);
}

test("admin and account pages put an icon before their title", async ({ page }) => {
  for (const path of ["/admin", "/admin/users", "/admin/sessions", "/admin/settings", "/account"]) {
    await ready(page, path);
    const title = page.getByRole("heading", { level: 1 });
    await expectLabelIcon(title, "page", 24);
    await expectNameIsText(title);
  }
});

test("every admin menu entry and settings tab shows an icon", async ({ page }) => {
  await ready(page, "/admin/settings");
  const entries = page.locator('[data-slot="sidebar-content"]').getByRole("link");
  expect(await entries.count()).toBeGreaterThan(1);
  for (const entry of await entries.all()) {
    await expect(entry.locator("svg").first()).toBeVisible();
  }

  const tabs = page.getByRole("tab");
  expect(await tabs.count()).toBeGreaterThanOrEqual(3);
  for (const tab of await tabs.all()) {
    await expectLabelIcon(tab, "inline", 16);
    await expectNameIsText(tab);
  }
  // Each section of the authentication tab names its topic with an icon too.
  await tabs.nth(2).click();
  const sections = page.getByRole("tabpanel").getByRole("heading", { level: 2 });
  expect(await sections.count()).toBeGreaterThan(0);
  for (const section of await sections.all()) await expectLabelIcon(section, "section", 16);
});

test("the account page's section menu shows an icon for each section", async ({ page }) => {
  await ready(page, "/account");
  const menu = page.locator("nav").filter({ has: page.locator('button[aria-current="page"]') });
  const items = menu.getByRole("button");
  expect(await items.count()).toBeGreaterThan(1);
  for (const item of await items.all()) {
    await expectLabelIcon(item, "inline", 16);
    await expectNameIsText(item);
  }
  await expectLabelIcon(page.locator('[data-slot="card-title"]').first(), "section", 16);
});

test.describe("signed out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("the sign-in card names itself with an icon", async ({ page }) => {
    await ready(page, "/login");
    await expectLabelIcon(page.locator('[data-slot="card-title"]').first(), "section", 16);
  });
});
