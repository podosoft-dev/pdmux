import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { serve } from "./server";

/** Places of the shell and of a host's page that are short of room, or said a thing twice: each is measured in both languages. */
const LANGS = ["en", "ko"] as const;
type Lang = (typeof LANGS)[number];
interface Words { dash: { ports: { pick: string; loopback: string; exposed: string; reach: string }; mcp: { title: string; summaryNone: string } }; vm: { hint: Record<"stop" | "reset", string>; confirm: { attached: string } } }
const WORDS = Object.fromEntries(LANGS.map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8"))])) as Record<Lang, Words>;

async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function on(browser: Browser, width: number, run: (page: Page) => Promise<void>): Promise<void> {
  const small = width < 600;
  const context = await browser.newContext({ viewport: { width, height: width === 320 ? 568 : small ? 844 : 900 }, hasTouch: small, isMobile: small });
  const page = await context.newPage();
  await serve(page);
  await run(page);
  await context.close();
}

for (const lang of LANGS) {
  for (const theme of ["light", "dark"] as const) {
    test(`[TC-PDWEB-518] every name of the rail stands inside its cell, and its cell inside the rail (${lang}, ${theme})`, async ({ page }) => {
      await serve(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/?part=rail&lang=${lang}${theme === "dark" ? "&dark" : ""}`);
      await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("aria-current", "page");
      await page.evaluate(() => document.fonts.ready);
      const cells = await page.locator("[data-pdmux-nav-label]").evaluateAll((names) => names.map((name) => {
        const range = document.createRange();
        range.selectNodeContents(name);
        const text = range.getBoundingClientRect();
        const cell = name.closest("a")!.getBoundingClientRect();
        const rail = name.closest("nav")!.getBoundingClientRect();
        return { name: name.textContent!, text: text.width, cell: cell.width, before: text.left - cell.left, after: cell.right - text.right, rail: rail.width, out: Math.max(rail.left - cell.left, cell.right - rail.right) };
      }));
      console.log(`TC-PDWEB-518 ${lang} ${cells.map((cell) => `${cell.name} ${cell.text.toFixed(1)}/${cell.cell.toFixed(1)}`).join(", ")}, rail ${cells[0]?.rail}`);
      if (process.env.SHOTS) await page.getByTestId("shell-rail").screenshot({ path: join(process.env.SHOTS, `rail-1440-${lang}-${theme}.png`) });
      expect(cells).toHaveLength(4);
      for (const cell of cells) {
        expect(Math.min(cell.before, cell.after), `${cell.name}: room beside the name`).toBeGreaterThanOrEqual(1);
        expect(cell.out, `${cell.name}: its cell sticks out of the rail`).toBeLessThanOrEqual(0);
      }
    });
  }

  for (const action of ["stop", "reset"] as const) {
    test(`[TC-PDWEB-519] the window before ${action} says once that unsaved work is lost (${lang})`, async ({ page }) => {
      await serve(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/?part=power&lang=${lang}`);
      await page.locator("[data-pdmux-vm-phase]").click();
      await page.locator(`[data-pdmux-vm-action='${action}']`).click();
      const dialog = page.getByTestId("vm-power-confirm");
      const { hint, confirm } = WORDS[lang].vm;
      // What the action does, the work it loses with it, and the terminals it cuts: nothing between the two.
      await expect(dialog).toContainText(`${hint[action]} ${confirm.attached.replace("{attached}", "1").replace("{mine}", "1")}`);
      if (lang === "en") expect((await dialog.textContent())!.match(/unsaved/gi)).toHaveLength(1);
      await shot(page, `force-${action}-1440-${lang}`);
    });
  }

  for (const width of [320, 390, 1440]) {
    test(`[TC-PDWEB-521] a port is picked without scrolling sideways (${width}px, ${lang})`, async ({ browser }) => {
      await on(browser, width, async (page) => {
        const { ports } = WORDS[lang].dash;
        await page.goto(`/?part=host&lang=${lang}`);
        await page.getByTestId("service-add").click();
        const picker = page.getByTestId("service-port-picker");
        await expect(picker.getByTestId("port-pick-5432")).toBeVisible();
        await shot(page, `add-service-${width}-${lang}`);
        // Nothing in the list is wider than the list: its box cuts what is.
        const wide = await picker.evaluate((root) => [...root.querySelectorAll<HTMLElement>("*")].filter((one) => !one.closest(".sr-only") && one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).overflowX !== "visible").map((one) => `${one.tagName} ${one.className.slice(0, 40)}: ${one.scrollWidth} in ${one.clientWidth}`));
        expect(wide).toEqual([]);
        const list = (await picker.locator("table").boundingBox())!;
        for (const port of [3000, 5432]) {
          const pick = (await picker.getByTestId(`port-pick-${port}`).boundingBox())!;
          expect(pick.x).toBeGreaterThanOrEqual(list.x);
          expect(pick.x + pick.width).toBeLessThanOrEqual(list.x + list.width);
          if (width < 600) expect(pick.height).toBeGreaterThanOrEqual(44);
        }
        // Who can reach the port is what a person decides by, so it is said at every width.
        await expect(picker.getByText(ports.loopback, { exact: true }).filter({ visible: true })).toHaveCount(1);
        await expect(picker.getByText(ports.exposed, { exact: true }).filter({ visible: true })).toHaveCount(1);
        const pick = picker.getByTestId("port-pick-5432");
        await (width < 600 ? pick.tap() : pick.click());
        await expect(page.getByTestId("service-port")).toHaveValue("5432");
        await expect(page.getByTestId("service-label")).not.toHaveValue("");
        await shot(page, `add-service-picked-${width}-${lang}`);
      });
    });
  }

  for (const width of [320, 390, 1440]) {
    test(`[TC-PDWEB-522] no title of a host's cards is broken inside a word (${width}px, ${lang})`, async ({ browser }) => {
      await on(browser, width, async (page) => {
        await page.goto(`/?part=host&lang=${lang}`);
        const summary = page.getByTestId("host-connection-summary");
        await expect(summary).toHaveText(WORDS[lang].dash.mcp.summaryNone);
        await page.evaluate(() => document.fonts.ready);
        const titles = await page.locator("[data-slot='card-title']").evaluateAll((all) => all.map((title) => {
          const walk = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
          const words: { word: string; lines: number }[] = [];
          const tops = new Set<number>();
          while (walk.nextNode()) {
            const node = walk.currentNode as Text;
            if (node.parentElement!.closest(".sr-only")) continue;
            for (const match of node.data.matchAll(/\S+/g)) {
              const range = document.createRange();
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              const at = new Set([...range.getClientRects()].map((one) => Math.round(one.top)));
              for (const top of at) tops.add(top);
              words.push({ word: match[0], lines: at.size });
            }
          }
          return { title: title.textContent!.trim(), words, lines: tops.size, width: title.getBoundingClientRect().width };
        }));
        console.log(`TC-PDWEB-522 ${width} ${lang} ${titles.map((one) => `${one.title.slice(0, 24)} ${Math.round(one.width)}`).join(", ")}`);
        await page.getByTestId("host-connection-toggle").scrollIntoViewIfNeeded();
        await shot(page, `host-cards-${width}-${lang}`);
        expect(titles.map((one) => one.title)).toContain(WORDS[lang].dash.mcp.title);
        expect(titles.flatMap((one) => one.words.filter((word) => word.lines > 1).map((word) => `${one.title}: ${word.word} on ${word.lines} lines`))).toEqual([]);
        expect(titles.find((one) => one.title === WORDS[lang].dash.mcp.title)!.lines).toBe(1);
        // The title comes first, and what is said beside it is not on it.
        const title = page.getByTestId("host-connection-toggle").locator("[data-slot='card-title']");
        const [a, b] = [(await title.boundingBox())!, (await summary.boundingBox())!];
        expect(a.y).toBeLessThanOrEqual(b.y + 4);
        expect(a.x + a.width <= b.x + 0.5 || a.y + a.height <= b.y + 0.5).toBe(true);
      });
    });
  }
}
