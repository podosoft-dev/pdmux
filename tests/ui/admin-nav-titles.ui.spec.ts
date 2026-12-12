import { expect, test } from "@playwright/test";
import { ready } from "../helpers/hydration";
import { NOT_PORTED, usesSharedDesign } from "../helpers/admin-design";

// A menu entry and the page it opens use the same word (docs/DESIGN.md, "Words"):
// the person who clicked "Sessions" lands on "Sessions", and the breadcrumb says it
// too. This walks every entry the admin sidebar shows, the app's and the modules'
// included, so a page added later is checked without touching this spec.
test("every admin menu entry names the page it opens", async ({ page }) => {
  await ready(page, "/admin");
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  const sidebar = page.locator('[data-sidebar="sidebar"]');
  const links = sidebar.locator('[data-sidebar="menu-button"][href^="/admin"]');
  const entries = await links.evaluateAll((elements) =>
    elements.map((element) => ({ href: element.getAttribute("href") ?? "", name: element.textContent?.trim() ?? "" })),
  );
  expect(entries.length).toBeGreaterThanOrEqual(3);

  const wrong: string[] = [];
  for (const entry of entries) {
    await sidebar.locator(`[data-sidebar="menu-button"][href="${entry.href}"]`).click();
    await expect(page).toHaveURL((url) => url.pathname === entry.href);
    // An app's own page may predate the shared header; its first heading is its title then.
    const title = page.locator('main [data-slot="page-header"] h1, main h1').first();
    await expect(title).toBeVisible();
    const heading = (await title.innerText()).trim();
    const crumb = (await page.locator('[data-slot="breadcrumb-page"]').first().innerText()).trim();
    if (heading !== entry.name) wrong.push(`${entry.href}: menu "${entry.name}", page title "${heading}"`);
    if (crumb !== entry.name) wrong.push(`${entry.href}: menu "${entry.name}", breadcrumb "${crumb}"`);
  }
  expect(wrong).toEqual([]);
});
