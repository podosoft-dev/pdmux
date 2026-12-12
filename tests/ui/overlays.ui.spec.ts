import { expect, test, type Locator, type Page } from "@playwright/test";
import { ready } from "../helpers/hydration";

// A popup darkens the page behind it and never blurs it (docs/DESIGN.md, "Popups").
// shadcn-svelte's overlays carry `backdrop-blur-xs` and a 10% black; the managed
// `app.css` overrides every `*-overlay` slot with the scrim token and no filter.

async function scrim(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--scrim)";
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
}

async function expectScrim(page: Page, overlay: Locator): Promise<void> {
  await expect(overlay).toBeVisible();
  // Read after the fade-in, so the colour is the resting one.
  await expect.poll(() => overlay.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  const style = await overlay.evaluate((el) => {
    const computed = getComputedStyle(el);
    return { filter: computed.backdropFilter, background: computed.backgroundColor };
  });
  expect(style.filter, "the page behind a popup is not blurred").toBe("none");
  expect(style.background, "the overlay is the scrim token").toBe(await scrim(page));
}

test("a dialog darkens the page without blurring it", async ({ page }) => {
  await ready(page, "/admin/users");
  await page.getByRole("button", { name: "Add user" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectScrim(page, page.locator('[data-slot="dialog-overlay"]'));
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a sheet darkens the page without blurring it", async ({ page }) => {
    await ready(page, "/admin");
    await page.locator('[data-slot="sidebar-trigger"]').click();
    await expectScrim(page, page.locator('[data-slot="sheet-overlay"]'));
  });
});
