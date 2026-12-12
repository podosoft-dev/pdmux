import { expect, test, type Page } from "@playwright/test";
import { ADMIN, USER } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

// The shared toolbar: filters + search both commit on the Search button; the
// search field itself is selectable (Email, Name, ...).
const filterSelects = '[data-slot="table-toolbar"] [role="group"] button[data-slot="select-trigger"]';
const fieldSelect = 'form[role="search"] button[data-slot="select-trigger"]';
test("users toolbar searches only when Search is pressed", async ({ page }) => {
  await ready(page, "/admin/users");
  const main = page.getByRole("main");
  await page.locator("#toolbar-search").fill(ADMIN.email);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(main.getByRole("cell", { name: ADMIN.email, exact: true })).toBeVisible();
  await expect(main.getByRole("cell", { name: USER.email, exact: true })).toHaveCount(0);
});

test("users toolbar applies filter + search together on Search", async ({ page }) => {
  await ready(page, "/admin/users");
  const main = page.getByRole("main");
  await page.locator(filterSelects).first().click(); // Role select
  await page.getByRole("option", { name: "Admin", exact: true }).click();
  // Selecting a filter stages it; nothing applies until Search is pressed.
  const filtered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/admin/users" && url.searchParams.get("role") === "admin";
  });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  expect((await filtered).ok()).toBeTruthy();
  await expect(main.getByRole("cell", { name: ADMIN.email, exact: true })).toBeVisible();
  await expect(main.getByRole("cell", { name: USER.email, exact: true })).toHaveCount(0);
});

test("users toolbar combines the role and status filters", async ({ page }) => {
  await ready(page, "/admin/users");
  const main = page.getByRole("main");
  const roleSelect = page.locator(filterSelects).first();
  const statusSelect = page.locator(filterSelects).nth(1);
  await roleSelect.click();
  await page.getByRole("option", { name: "Admin", exact: true }).click();
  await statusSelect.click();
  await page.getByRole("option", { name: "Active", exact: true }).click();
  await expect(roleSelect).toContainText("Admin");
  await expect(statusSelect).toContainText("Active");

  const filtered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/admin/users" &&
      url.searchParams.get("role") === "admin" &&
      url.searchParams.get("status") === "active";
  });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  expect((await filtered).ok()).toBeTruthy();
  await expect(main.getByRole("cell", { name: ADMIN.email, exact: true })).toBeVisible();
  await expect(main.getByRole("cell", { name: USER.email, exact: true })).toHaveCount(0);
});

test("users toolbar can pick the search field", async ({ page }) => {
  await ready(page, "/admin/users");
  const field = page.locator(fieldSelect);
  await field.click();
  await page.getByRole("option", { name: "Name", exact: true }).click();
  await expect(field).toContainText("Name");
});

async function rect(page: Page, selector: string) {
  const b = await page.locator(selector).first().boundingBox();
  if (!b) throw new Error(`${selector} is not rendered`);
  return b;
}

test("users toolbar is one quiet row on desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page, "/admin/users");
  const toolbar = page.locator('[data-slot="table-toolbar"]');
  // No box around it and no row headings: one row of 32px controls.
  await expect(toolbar).toHaveCSS("border-top-width", "0px");
  await expect(toolbar.getByText("Filter", { exact: true })).toHaveCount(0);
  const bar = await rect(page, '[data-slot="table-toolbar"]');
  expect(bar.height).toBeLessThanOrEqual(40);
  const input = await rect(page, "#toolbar-search");
  expect(input.width).toBe(320);
  expect(input.height).toBe(32);
  // The search group comes first, the filters after it, on the same row.
  const field = await rect(page, fieldSelect);
  const role = await rect(page, filterSelects);
  expect(field.x).toBeLessThan(input.x);
  expect(role.x).toBeGreaterThan(input.x + input.width);
  expect(Math.abs(role.y - input.y)).toBeLessThan(1);
  // The table follows directly.
  const firstRow = await rect(page, "main tbody tr");
  expect(firstRow.y - (bar.y + bar.height)).toBeLessThanOrEqual(56);
});

test.describe("on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("users toolbar lines its controls up and keeps them 44px", async ({ page }) => {
    await ready(page, "/admin/users");
    const bar = await rect(page, '[data-slot="table-toolbar"]');
    const controls = page.locator('[data-slot="table-toolbar"] button[data-slot="select-trigger"], #toolbar-search');
    const lefts: number[] = [];
    for (const control of await page.locator(`${filterSelects}, form[role="search"]`).all()) {
      const box = await control.boundingBox();
      if (box) lefts.push(Math.round(box.x));
    }
    expect(lefts.length).toBe(3); // the search group and two filters
    // The search group takes the whole first row.
    expect(Math.round((await rect(page, 'form[role="search"]')).width)).toBe(Math.round(bar.width));
    for (const left of lefts) expect(left).toBe(Math.round(bar.x));
    for (const control of await controls.all()) {
      const box = await control.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    const button = await rect(page, 'form[role="search"] button[type="submit"]');
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
      .toBe(0);
    const firstRow = await rect(page, "main tbody tr");
    expect(firstRow.y).toBeGreaterThan(bar.y + bar.height);
  });
});

test("users toolbar keeps the desktop search box on one row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ready(page, "/admin/users");
  const input = await page.locator("#toolbar-search").boundingBox();
  const field = await page.locator(fieldSelect).boundingBox();
  if (!input || !field) throw new Error("expected the toolbar to render");
  expect(input.width).toBe(320);
  expect(Math.abs(input.y + input.height / 2 - (field.y + field.height / 2))).toBeLessThan(1);
});
