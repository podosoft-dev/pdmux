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

// A phone once showed a host page's header as back, chip and two buttons with no title:
// the title block could shrink to 0px beside actions that do not shrink. The header on
// /admin/users is given a 14-character title, a status chip and a second action (the
// layout is the header's classes, not the page's content), and must keep the title.
for (const width of [390, 320]) {
  test(`the page header keeps its title beside a status and two actions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await ready(page, "/admin/users");
    test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
    await expect(page.locator('[data-slot="status-chip"]').first()).toBeAttached();
    const header = await page.evaluate(() => {
      const root = document.querySelector('main [data-slot="page-header"]')!;
      const h1 = root.querySelector("h1")!;
      h1.textContent = "Production web";
      const chip = document.querySelector('[data-slot="status-chip"]')!.cloneNode(true) as HTMLElement;
      h1.after(chip);
      const button = root.querySelector('[data-slot="button"]')!;
      button.after(button.cloneNode(true));
      const box = (el: Element) => el.getBoundingClientRect();
      const parts = [h1, chip, ...root.querySelectorAll('[data-slot="button"]')].map(box);
      const overlaps = parts.flatMap((a, i) =>
        parts.slice(i + 1).flatMap((b, j) =>
          a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5 ? [`${i} and ${i + j + 1}`] : [],
        ),
      );
      return { width: box(h1).width, perChar: h1.scrollWidth / h1.textContent!.length, overlaps };
    });
    expect(header.width, `the title is ${Math.round(header.width)}px, ten characters are ${Math.round(header.perChar * 10)}px`)
      .toBeGreaterThanOrEqual(header.perChar * 10);
    expect(header.overlaps, "parts of the header overlap").toEqual([]);
  });

  // The analytics dashboard puts six controls in its actions. The actions box did
  // not shrink, so on a phone it kept its one-line width and the last controls
  // were cut off at the screen's edge; it now wraps inside the row.
  test(`the page header wraps many actions inside the row at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await ready(page, "/admin/users");
    test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
    const outside = await page.evaluate(() => {
      const root = document.querySelector('main [data-slot="page-header"]')!;
      const button = root.querySelector('[data-slot="button"]')!;
      for (let i = 0; i < 5; i++) button.after(button.cloneNode(true));
      const right = root.getBoundingClientRect().right;
      return [...root.querySelectorAll('[data-slot="button"]')]
        .map((el) => Math.round(el.getBoundingClientRect().right - right))
        .filter((over) => over > 0);
    });
    expect(outside, "actions past the header's right edge (px)").toEqual([]);
  });
}
