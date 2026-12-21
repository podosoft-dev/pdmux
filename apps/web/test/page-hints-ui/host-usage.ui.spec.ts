import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

/**
 * What a host's page and the hosts table say of its AI accounts: one whose limits have all reset (Codex), one that was
 * measured (Gemini) and one whose limits nobody could read (Claude). And how old a value is, with the account's one value
 * on each of its hosts (`?usage=old`). `shell.ts` has the reports.
 */
const LANGS = ["en", "ko"] as const;
type Lang = (typeof LANGS)[number];
interface Words { pdmux: { usage: Record<"left" | "none" | "resetAgo" | "days" | "measuredAgo" | "elsewhere", string>; pane: { activity: { hours: string } } }; dash: { usageWindow: { weekly: string } }; overview: { hosts: { usageHelp: string } } }
const ALL = Object.fromEntries(LANGS.map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words])) as Record<Lang, Words>;
const WORDS = Object.fromEntries(LANGS.map((lang) => [lang, ALL[lang].pdmux.usage])) as Record<Lang, Words["pdmux"]["usage"]>;
const ago = (lang: Lang, n: number, unit: "hours" | "days"): string => WORDS[lang].measuredAgo.replace("{age}", (unit === "days" ? WORDS[lang].days : ALL[lang].pdmux.pane.activity.hours).replace("{n}", String(n)));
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

for (const lang of LANGS) {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 390, 1440]) {
      test(`[TC-PDWEB-565] a host's page says when an old value was measured, and dims it (${width}px, ${lang}, ${theme})`, async ({ browser }) => {
        await on(browser, width, theme, `/?part=host&usage=old&lang=${lang}`, async (page) => {
          const rows = page.getByTestId("host-usage-ai");
          await rows.scrollIntoViewIfNeeded();
          const row = (provider: string): Locator => rows.locator(`[data-pdmux-agent="${provider}"]`);
          const age = (provider: string): Locator => row(provider).locator("[data-pdmux-usage-age]");
          const dim = (provider: string): Promise<string[]> => row(provider).locator(".pdmux-metric-value").evaluateAll((all) => all.map((one) => getComputedStyle(one).opacity));
          // The week of the account was measured on the other host, three hours ago; the session here, just now.
          await expect(age("claude")).toHaveText(`${ALL[lang].dash.usageWindow.weekly}: ${ago(lang, 3, "hours")}`);
          await expect(row("claude").locator("[data-pdmux-window='weekly']")).toHaveAttribute("aria-label", new RegExp(`82%.*18%.*${WORDS[lang].elsewhere}$`));
          await expect(row("claude").locator("[data-pdmux-window='session']")).not.toHaveAttribute("aria-label", new RegExp(WORDS[lang].elsewhere));
          await expect(age("codex")).toHaveText(ago(lang, 3, "days"));
          await expect(age("gemini")).toHaveText(ago(lang, 1, "hours"));
          expect([await dim("claude"), await dim("codex"), await dim("gemini")]).toEqual([["1", "0.45"], ["0.45"], ["1", "1"]]);
          if (lang === "ko") expect(`${await rows.innerText()} ${(await rows.locator("[title]").evaluateAll((all) => all.map((one) => one.getAttribute("title")))).join(" ")}`).not.toMatch(/hour|minute|ago|snapshot/);
          const card = (await rows.boundingBox())!;
          for (const provider of ["claude", "codex", "gemini"]) {
            expect(await cut(row(provider)), provider).toEqual([]);
            const [text, gauge] = [(await age(provider).boundingBox())!, (await row(provider).locator(".pdmux-gauge").first().boundingBox())!];
            expect(text.x + text.width).toBeLessThanOrEqual(card.x + card.width + 1);
            // Under the bars, which keep the width they have without it.
            expect(text.y).toBeGreaterThanOrEqual(gauge.y + gauge.height - 1);
            expect(gauge.width, provider).toBeGreaterThan(8);
          }
          await shot(page, `age-host-${width}-${lang}-${theme}`);
          const hint = page.getByTestId("host-usage").locator("[data-slot='card-header']").getByTestId("info-hint");
          await expect(hint).toHaveCount(1);
          await hint.click();
          await expect(page.getByTestId("info-hint-content")).toContainText(ALL[lang].overview.hosts.usageHelp);
          await shot(page, `age-host-hint-${width}-${lang}-${theme}`);
        });
      });
    }

    for (const width of [912, 1440]) {
      test(`[TC-PDWEB-565] the hosts table says it under the chip, which stays where it was (${width}px, ${lang}, ${theme})`, async ({ browser }) => {
        await on(browser, width, theme, `/?part=hosts&usage=old&lang=${lang}`, async (page) => {
          const row = (host: string): Locator => page.locator("tr", { has: page.getByTestId(`host-open-${host}`) });
          const chip = (host: string): Locator => row(host).locator("[data-slot='status-chip']");
          const age = (host: string): Locator => row(host).getByTestId(`host-usage-age-${host}`);
          // One account, one value: the host that has just sent 63 shows it too, and says aloud that it is another's.
          for (const host of ["build-01", "laptop-lee"]) {
            await expect(chip(host)).toHaveText("Claude 82%");
            await expect(age(host)).toHaveText(ago(lang, 3, "hours"));
          }
          await expect(row("build-01")).toContainText(WORDS[lang].elsewhere);
          await expect(row("laptop-lee")).not.toContainText(WORDS[lang].elsewhere);
          await expect(chip("archive-box")).toHaveText("Codex 97%");
          await expect(chip("archive-box")).toHaveAttribute("data-kind", "danger");
          await expect(age("archive-box")).toHaveText(ago(lang, 3, "days"));
          // Measured a minute ago, on a clock three hours behind.
          await expect(chip("lab-02")).toHaveText("Claude 45%");
          await expect(age("lab-02")).toHaveCount(0);
          const opacity = (host: string): Promise<string> => chip(host).evaluate((one) => getComputedStyle(one).opacity);
          expect([await opacity("laptop-lee"), await opacity("lab-02")]).toEqual(["0.6", "1"]);
          const box = async (one: Locator) => (await one.boundingBox())!;
          const [old, fresh, words] = [await box(chip("laptop-lee")), await box(chip("lab-02")), await box(age("laptop-lee"))];
          expect([old.x, old.height]).toEqual([fresh.x, fresh.height]);
          expect(words.y).toBeGreaterThanOrEqual(old.y + old.height - 1);
          const cell = await box(row("laptop-lee").locator("td", { has: page.locator("[data-slot='status-chip']") }));
          for (const one of [old, words]) expect(one.x + one.width).toBeLessThanOrEqual(cell.x + cell.width + 1);
          expect(words.height, "on one line").toBeLessThan(20);
          expect(Math.abs((await box(row("laptop-lee"))).height - (await box(row("lab-02"))).height)).toBeLessThanOrEqual(4);
          const table = page.locator("table");
          expect(await table.evaluate((one) => one.scrollWidth - one.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
          await shot(page, `age-hosts-${width}-${lang}-${theme}`);
        });
      });
    }
  }

  test(`[TC-PDWEB-565] on a phone the hosts list has no usage, so its rows are as they were (320px, ${lang})`, async ({ browser }) => {
    await on(browser, 320, "light", `/?part=hosts&usage=old&lang=${lang}`, async (page) => {
      await expect(page.getByTestId("host-open-laptop-lee")).toBeVisible();
      await expect(page.getByTestId("host-usage-age-laptop-lee")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await shot(page, `age-hosts-320-${lang}-light`);
    });
  });
}
