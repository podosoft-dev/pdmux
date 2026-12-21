import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

/**
 * What a host's page and the hosts table say of its AI accounts: one whose limits have all reset (Codex), one that was
 * measured (Gemini) and one whose limits nobody could read (Claude). `shell.ts` has the reports (`?usage`).
 */
const LANGS = ["en", "ko"] as const;
type Lang = (typeof LANGS)[number];
interface Words { pdmux: { usage: Record<"left" | "none" | "resetAgo" | "days", string> } }
const WORDS = Object.fromEntries(LANGS.map((lang) => [lang, (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words).pdmux.usage])) as Record<Lang, Words["pdmux"]["usage"]>;
const said = (lang: Lang): string => WORDS[lang].resetAgo.replace("{age}", WORDS[lang].days.replace("{n}", "2"));

async function on(browser: Browser, width: number, theme: string, path: string, run: (page: Page) => Promise<void>): Promise<void> {
  const small = width < 600;
  const context = await browser.newContext({ viewport: { width, height: small ? 844 : 900 }, hasTouch: small, isMobile: small });
  const page = await context.newPage();
  await serve(page);
  await page.goto(`${path}${theme === "dark" ? "&dark" : ""}`);
  await page.evaluate(() => document.fonts.ready);
  await run(page);
  await context.close();
}

async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

/** The parts of `root` whose text is wider than their box, which cuts it. */
const cut = (root: Locator): Promise<string[]> =>
  root.evaluate((box) => [box, ...box.querySelectorAll<HTMLElement>("*")].filter((one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).overflowX !== "visible").map((one) => one.textContent ?? ""));
const color = (text: Locator): Promise<string> => text.evaluate((one) => getComputedStyle(one).color);

for (const lang of LANGS) {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 390, 1440]) {
      test(`[TC-PDWEB-551] a host's page says which account is full since its limits reset (${width}px, ${lang}, ${theme})`, async ({ browser }) => {
        await on(browser, width, theme, `/?part=host&usage&lang=${lang}`, async (page) => {
          const rows = page.getByTestId("host-usage-ai");
          await rows.scrollIntoViewIfNeeded();
          const row = (provider: string): Locator => rows.locator(`[data-pdmux-agent="${provider}"]`);
          const reset = row("codex").locator("[data-pdmux-usage-reset]");
          await expect(reset).toHaveText(new RegExp(`^\\s*${said(lang)}\\s+100% ${WORDS[lang].left}\\s*$`));
          await expect(row("codex").locator(".pdmux-gauge")).toHaveCount(0);
          await expect(row("claude")).toContainText(WORDS[lang].none);
          await expect(row("gemini").locator(".pdmux-gauge")).toHaveCount(2);
          // As a measured value is drawn, and not as something to act on.
          expect(await color(reset.locator("b"))).toBe(await color(row("gemini").locator(".pdmux-metric-value").first()));
          expect(await cut(row("codex"))).toEqual([]);
          const [box, card] = [(await reset.boundingBox())!, (await rows.boundingBox())!];
          expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width + 1);
          await shot(page, `host-${width}-${lang}-${theme}`);
        });
      });
    }

    // 912: what the shell's rail and list leave of a 1200px window, the narrowest with every column.
    for (const width of [912, 1440]) {
      test(`[TC-PDWEB-551] the hosts table says it too, and nothing of one nobody could read (${width}px, ${lang}, ${theme})`, async ({ browser }) => {
        await on(browser, width, theme, `/?part=hosts&usage&lang=${lang}`, async (page) => {
          const row = (host: string): Locator => page.locator("tr", { has: page.getByTestId(`host-open-${host}`) });
          const chip = (host: string): Locator => row(host).locator("[data-slot='status-chip']");
          await expect(chip("laptop-lee")).toHaveText("Codex 0%");
          await expect(row("laptop-lee").getByTestId("host-usage-reset-laptop-lee")).toHaveText(said(lang));
          await expect(chip("laptop-lee")).toHaveAttribute("data-kind", "idle");
          await expect(chip("build-01")).toHaveText("Gemini 60%");
          await expect(chip("lab-02")).toHaveCount(0);
          await expect(page.locator("[data-testid^='host-usage-reset-']")).toHaveCount(1);
          const heights = await Promise.all(["laptop-lee", "lab-02"].map(async (host) => (await row(host).boundingBox())!.height));
          expect(Math.abs(heights[0]! - heights[1]!)).toBeLessThanOrEqual(4);
          const table = page.locator("table");
          expect(await table.evaluate((one) => one.scrollWidth - one.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
          await shot(page, `hosts-${width}-${lang}-${theme}`);
        });
      });
    }
  }
}
