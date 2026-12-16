import { expect, test } from "@playwright/test";
import { clipped, shot } from "./looks";

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-453] the body a notify step sent is plain text that is not cut off, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto(`/?lang=${lang}&body=long&cut`);
      const block = page.getByTestId("workflow-step-sent-body");
      await expect(block).toHaveCount(1);
      // Folded until it is opened, and the summary is a target a thumb can hit.
      const summary = block.locator("summary");
      expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      await summary.click();
      const text = page.getByTestId("workflow-step-sent-body-text");
      await expect(text).toBeVisible();
      // The box scrolls inside itself: it never widens the page, and its own width fits the screen.
      expect(await text.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      const box = (await text.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
      expect(box.height).toBeGreaterThan(40);
      await expect(page.getByTestId("workflow-step-sent-body-cut")).toBeVisible();
      expect(await clipped(page)).toEqual([]);
      await shot(page, `body-${size.name}-${lang}`);
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await shot(page, `body-${size.name}-${lang}-dark`);
    });
  }
}

test("[TC-PDWEB-453] markup in the body is drawn as the characters it is made of", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?lang=en&body=markup");
  await page.getByTestId("workflow-step-sent-body").locator("summary").click();
  const text = page.getByTestId("workflow-step-sent-body-text");
  await expect(text).toContainText('<b>bold</b> **star** [a](https://evil.example) <img src=x onerror="alert(1)">');
  await expect(text.locator("*")).toHaveCount(0);
  await expect(page.locator("main img, main b, main a[href*='evil']")).toHaveCount(0);
});
