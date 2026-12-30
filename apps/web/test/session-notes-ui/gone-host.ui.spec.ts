import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

/** A host that stopped answering, in the list column: its name comes before the words that say so. */
const NOW = Date.parse("2026-12-18T02:10:00Z");
interface Words {
  pdmux: { pane: { activity: { hours: string } } };
}
const LANGS = ["en", "ko"] as const;
type Lang = (typeof LANGS)[number];
const catalog = (lang: Lang) => readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8");
/** "2h", in the catalogue's words. */
const age = (lang: Lang): string => (JSON.parse(catalog(lang)) as Words).pdmux.pane.activity.hours.replace("{n}", "2");

async function row(page: Page, label: string, lang: Lang, dark = false) {
  await serve(page, []);
  const host = { label, online: false, connected: false, lastSeenAt: new Date(NOW - 2 * 3_600_000).toISOString() };
  await page.goto(`/?part=list&lang=${lang}${dark ? "&dark" : ""}&host=${encodeURIComponent(JSON.stringify(host))}`);
  // The column's own width (`LIST_WIDTH`); the test page gives it 8px more.
  await page.addStyleTag({ content: "[data-pdmux-sidebar] { width: 232px !important }" });
  const button = page.locator("[data-pdmux-item='host']");
  await expect(button.locator("[data-pdmux-name]")).toHaveText(label);
  await page.evaluate(() => document.fonts.ready);
  if (process.env.SHOTS) {
    const pointer = await page.evaluate(() => (matchMedia("(pointer: coarse)").matches ? "touch" : "mouse"));
    await page.locator("[data-pdmux-sidebar]").screenshot({ path: join(process.env.SHOTS, `gone-${label}-${lang}-${dark ? "dark" : "light"}-${pointer}.png`) });
  }
  const seen = await button.evaluate((element) => {
    const part = (name: string) => element.querySelector<HTMLElement>(`[${name}]`)!;
    const name = part("data-pdmux-name");
    const words = part("data-pdmux-disconnected");
    const fold = element.querySelector<HTMLElement>("[data-pdmux-gone-word]");
    const box = (fold ?? words).getBoundingClientRect();
    const word = (fold?.lastElementChild ?? words).getBoundingClientRect();
    const since = (element.querySelector("[data-pdmux-gone-age]") ?? words).getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(name);
    return {
      cut: range.getBoundingClientRect().width - name.getBoundingClientRect().width,
      // Drawn whole, not at all, or in part: a part is what must never be.
      word: word.top >= box.bottom - 1 ? "folded" : word.right <= box.right + 0.5 && word.bottom <= box.bottom + 1 ? "whole" : "part",
      ageInside: since.width > 0 && since.right <= element.getBoundingClientRect().right + 0.5,
    };
  });
  return { button, seen };
}

function cases(pointer: string): void {
  for (const lang of LANGS) {
    for (const label of ["mac-def", "mac-named"]) {
      test(`[TC-PDWEB-622] ${label} is read whole when it stops answering (${lang}, ${pointer})`, async ({ page }) => {
        const { button, seen } = await row(page, label, lang);
        expect(seen.cut, "the name is cut").toBeLessThanOrEqual(0.5);
        expect(seen.word, "half a word is drawn").not.toBe("part");
        expect(seen.ageInside, "how long is not drawn").toBe(true);
        await expect(button.locator("[data-pdmux-disconnected]")).toContainText(age(lang));
        // Folded or not, the row's name says all of it.
        const words = await button.locator("[data-pdmux-disconnected]").textContent();
        await expect(button).toHaveAccessibleName(`${label} · ${words?.trim().replace(/\s+/g, " ")}`);
      });
    }
  }
}

test.describe("with a mouse", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  cases("mouse");

  test("[TC-PDWEB-622] a short name leaves the words whole, a long one keeps how long", async ({ page }) => {
    expect((await row(page, "nas", "en")).seen).toMatchObject({ word: "whole", ageInside: true });
    expect((await row(page, "mac-named", "en", true)).seen).toMatchObject({ word: "folded", ageInside: true });
    const long = (await row(page, "build-machine-in-the-second-rack", "en")).seen;
    expect(long).toMatchObject({ word: "folded", ageInside: true });
    expect(long.cut, "this name cannot fit").toBeGreaterThan(0);
  });
});

test.describe("under a finger", () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  cases("touch");
});
