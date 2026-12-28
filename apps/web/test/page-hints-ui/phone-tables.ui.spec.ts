import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

for (const touch of [true, false]) {
  const pointer = touch ? "coarse" : "fine";
  test.describe(`Admin controls with a ${pointer} pointer`, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: touch, isMobile: touch });
    test("[TC-PDWEB-516] touch targets grow without enlarging mouse controls", async ({ page }) => {
      await page.goto("/?part=controls");
      await expect(page.getByTestId("theme-toggle")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
      async function checkSize(target: Locator): Promise<void> {
        await expect(target).toBeVisible();
        const box = (await target.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        if (touch) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
        else expect(box.height).toBeLessThan(44);
      }
      await checkSize(page.getByTestId("theme-toggle"));
      await checkSize(page.getByRole("button", { name: "Language" }));
      await checkSize(page.locator('[data-slot="page-header"] a'));
      await checkSize(page.locator("thead th button").first());
      await page.locator("#parent").click();
      const item = page.locator('[data-slot="select-item"]').first();
      await expect(item).toBeVisible();
      await item.evaluate(async (el) => {
        await Promise.all(el.closest('[data-slot="select-content"]')?.getAnimations().map((a) => a.finished) ?? []);
      });
      await checkSize(item);
      await shot(page, `controls-${pointer}`);
    });
  });
}

test.describe("Empty agent token table", () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDWEB-533] the whole empty message fits at both ends of the table in ${lang}`, async ({ page }) => {
      const unexpected = await serve(page);
      const catalog = new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url);
      const message = JSON.parse(readFileSync(catalog, "utf8")).dash.tokens.empty;
      await page.goto(`/?part=host&lang=${lang}`);
      const card = page.getByTestId("host-tokens");
      const cell = card.locator("tbody td");
      await expect(cell).toHaveText(message);
      await page.evaluate(() => document.fonts.ready);
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const side of ["start", "end"]) {
        const frame = card.locator('[data-slot="table-container"]');
        const offset = await frame.evaluate((el, end) => {
          el.scrollLeft = end ? el.scrollWidth : 0;
          return el.scrollLeft;
        }, side === "end");
        if (side === "end") expect(offset).toBeGreaterThan(0);
        await expect.poll(() => cell.evaluate((el) => {
          const edge = el.closest('[data-slot="table-container"]')!.getBoundingClientRect();
          const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const margins: number[] = [];
          for (let node = words.nextNode(); node; node = words.nextNode()) {
            if (!node.textContent?.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const rect of range.getClientRects()) {
              margins.push(rect.left - edge.left, edge.right - rect.right);
            }
          }
          return margins.length ? Math.min(...margins) : -1;
        })).toBeGreaterThanOrEqual(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
        await shot(page, `empty-tokens-${lang}-${side}`);
      }
      expect(unexpected).toEqual([]);
    });
  }
});

for (const width of [320, 390, 768]) {
  test.describe(`Host rows at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
    test("[TC-PDWEB-621] a row's second line starts where the host's name does", async ({ page }) => {
      await serve(page);
      await page.goto("/?part=hosts-screen&many");
      const rows = page.locator("[data-pdmux-host-row]");
      await expect(rows).toHaveCount(30);
      const seen = await rows.evaluateAll((cells) => cells.map((cell) => ({
        standing: cell.getAttribute("data-pdmux-standing"),
        off: cell.querySelector("[data-pdmux-host-meta]")!.getBoundingClientRect().left - cell.querySelector("a")!.getBoundingClientRect().left,
      })));
      expect(new Set(seen.map((row) => row.standing))).toEqual(new Set(["connected", "never"]));
      expect(seen.filter((row) => Math.abs(row.off) > 0.5)).toEqual([]);
      await shot(page, `host-rows-${width}`);
    });
  });
}
