import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

/** What the page's own boxes hide below their edge: a box that shrank to the screen instead of scrolling. */
const cut = (page: Page, testId: string): Promise<string[]> =>
  page.getByTestId(testId).evaluate((region) =>
    [...region.children]
      .filter((el) => el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== "visible")
      .map((el) => `${el.getAttribute("data-slot") ?? el.getAttribute("data-testid") ?? el.tagName} ${el.clientHeight}/${el.scrollHeight}`));

const SCREENS = [
  { width: 390, height: 844, phone: true },
  { width: 320, height: 568, phone: true },
  { width: 1280, height: 720, phone: false },
];

for (const { width, height, phone } of SCREENS) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: phone, isMobile: phone });

    test("[TC-PDWEB-620] a long host list scrolls to its last host", async ({ page }) => {
      await serve(page);
      await page.goto("/?part=hosts-screen&many");
      const panel = page.getByTestId("hosts-panel");
      const rows = panel.locator("tbody tr");
      await expect(rows).toHaveCount(30);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `hosts-top-${width}.png`) });
      expect(await cut(page, "hosts-panel")).toEqual([]);
      const room = await panel.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollHeight - el.clientHeight;
      });
      expect(room).toBeGreaterThan(height / 2);
      await expect(rows.last()).toBeInViewport({ ratio: 1 });
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `hosts-end-${width}.png`) });
    });

    test("[TC-PDWEB-620] a host's page cuts none of its cards", async ({ page }) => {
      await serve(page);
      await page.goto("/?part=host-screen");
      await expect(page.getByTestId("host-tokens")).toBeAttached();
      expect(await cut(page, "host-page")).toEqual([]);
    });
  });
}
