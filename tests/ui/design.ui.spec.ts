import { expect, test, type Page } from "@playwright/test";
import { ADMIN } from "../helpers/accounts";
import { ready } from "../helpers/hydration";
import { NOT_PORTED, usesSharedDesign } from "../helpers/admin-design";

// admin storageState (project default)
// The admin console follows the shared design foundations (docs/DESIGN.md).
// The admin pages and layout are app-owned: checks on their markup run on the
// pages an app has ported and are recorded as skipped, with the reason, on the
// rest. Checks on managed components run everywhere.

async function box(page: Page, selector: string): Promise<{ width: number; height: number }> {
  const b = await page.locator(selector).first().boundingBox();
  if (!b) throw new Error(`${selector} is not rendered`);
  return b;
}

test("every admin page has the one page header: a 20px title at 600, no icon", async ({ page }) => {
  const paths = ["/admin", "/admin/users", "/admin/sessions", "/admin/settings", "/account"];
  const notPorted: string[] = [];
  for (const path of paths) {
    await ready(page, path);
    if (!(await usesSharedDesign(page))) {
      notPorted.push(path);
      continue;
    }
    const header = page.locator('[data-slot="page-header"]');
    await expect(header, path).toHaveCount(1);
    const title = header.getByRole("heading", { level: 1 });
    await expect(title).toHaveCSS("font-size", "20px");
    await expect(title).toHaveCSS("font-weight", "600");
    await expect(title.locator("svg")).toHaveCount(0);
  }
  if (notPorted.length) test.info().annotations.push({ type: "not ported", description: notPorted.join(", ") });
  test.skip(notPorted.length === paths.length, NOT_PORTED);
});

test("the admin shell keeps its sizes: 256px sidebar, 56px header, 44px table rows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page, "/admin/users");
  // The sidebar and the table are managed: these hold on every app.
  expect((await box(page, '[data-sidebar="sidebar"]')).width).toBeCloseTo(256, -1);
  const row = await box(page, "tbody tr");
  expect(row.height).toBeGreaterThanOrEqual(43);
  expect(row.height).toBeLessThanOrEqual(45);
  // The back-to-home link is always reachable: in the header of a ported
  // layout, in the sidebar footer otherwise, never both.
  await expect(page.getByTestId("admin-back-to-app")).toHaveCount(1);
  await expect(page.getByTestId("admin-back-to-app")).toBeVisible();
  // The rest is the owned layout and page.
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  expect((await box(page, '[data-slot="sidebar-inset"] > header')).height).toBe(56);
  // Built-in roles show their translated name, not the raw key. Search, so the
  // administrator's row is there however many users the suite has added.
  await page.locator("#toolbar-search").fill(ADMIN.email);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const adminRow = page.locator("tbody tr", { hasText: ADMIN.email });
  await expect(adminRow.locator('[data-slot="status-chip"]').first()).toHaveText("Admin");
  // The breadcrumb names the page from its menu entry.
  await expect(page.locator('[data-slot="breadcrumb-page"]')).toHaveText("Users");
});

test("statuses use the status tokens; the page has one filled button", async ({ page }) => {
  await ready(page, "/admin/users");
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  const chip = page.locator('[data-slot="status-chip"][data-kind="success"]').first();
  await expect(chip).toBeVisible();
  const [color, token] = await chip.evaluate((el) => [
    getComputedStyle(el).color,
    getComputedStyle(document.documentElement).getPropertyValue("--status-success").trim(),
  ]);
  const probe = await page.evaluate((value) => {
    const el = document.createElement("span");
    el.style.color = value;
    document.body.append(el);
    const resolved = getComputedStyle(el).color;
    el.remove();
    return resolved;
  }, token);
  expect(color).toBe(probe);

  // "Add user" is the only filled (primary) button; search is outlined.
  const filled = page.locator('main [data-slot="button"].bg-primary:visible');
  await expect(filled).toHaveCount(1);
  await expect(filled).toContainText("Add user");
});
