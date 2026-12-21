import { expect, test } from "@playwright/test";
import { ready } from "../helpers/hydration";

// admin storageState (project default)
test("collapsing the sidebar hides the brand instead of overflowing", async ({ page }) => {
  await ready(page, "/admin");
  const brand = page.getByTestId("sidebar-brand");
  const toggle = page.getByRole("button", { name: "Toggle Sidebar" });
  await expect(brand).toBeVisible();

  await toggle.click();
  await expect(brand).toBeHidden(); // icon-collapsed: label is hidden, not spilling out

  await toggle.click();
  await expect(brand).toBeVisible();
});

// The name of an app's own page can be one long word. It is cut in the breadcrumb, and the page
// area beside the sidebar keeps its width: 820 is a tablet with the sidebar open.
for (const width of [390, 820, 1280]) {
  test(`a long page name does not widen the admin console at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await ready(page, "/admin/users");
    const name = page.locator('[data-slot="breadcrumb-page"]');
    test.skip((await name.count()) === 0, "the admin layout draws no breadcrumb");
    await name.evaluate((element) => { element.textContent = "abcdefghij".repeat(16); });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page does not scroll sideways").toBeLessThanOrEqual(width);
    const back = page.getByTestId("admin-back-to-app").last();
    expect(await back.evaluate((element) => element.getBoundingClientRect().right), "the header's last button stays on the screen").toBeLessThanOrEqual(width);
  });
}
