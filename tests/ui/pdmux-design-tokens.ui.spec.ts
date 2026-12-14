import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openSidebar } from "../helpers/shell";
import { mockAppearance } from "../helpers/appearance";
import { SURFACES, mockAttention, paintOf } from "../helpers/attention";

/**
 * The design basics of the 2026-12 redesign, measured in the running app.
 *
 * ONE FAMILY. The app set no font, so every element took the browser's default for its kind: the
 * review screenshots (2026-12-12) showed inputs and help text in a different face from the labels
 * beside them. Pretendard is bundled (the desktop app is offline) and is `--font-sans`; Tailwind's
 * preflight gives form controls `font: inherit`, so an input and a button must report it too.
 *
 * ONE SET OF STATUS COLOURS. Success, warning, danger and info are used as text on the page
 * background and on cards, so each must clear 4.5:1 on both, in light and in dark; so must the
 * attention badge's digit on its fill.
 */

const STATUS = ["success", "warning", "danger", "info"] as const;

async function family(page: Page, selector: string): Promise<string> {
  const target = page.locator(selector).filter({ visible: true }).first();
  await expect(target, selector).toBeVisible();
  return target.evaluate((el) => getComputedStyle(el).fontFamily);
}

/** WCAG contrast of `--status-*` text on the page background and on a card, as painted. */
async function statusContrast(page: Page): Promise<Record<string, number>> {
  return page.evaluate((names) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgb = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
    };
    const luminance = (c: number[]): number =>
      c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const ratio = (a: number[], b: number[]): number => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100;
    };
    const out: Record<string, number> = {};
    // An undefined token would leave the probe in the inherited text colour and pass by accident.
    const root = getComputedStyle(document.documentElement);
    for (const name of names) if (!root.getPropertyValue(`--status-${name}`).trim()) out[`--status-${name} is not defined`] = 0;
    for (const surface of ["background", "card"]) {
      const box = document.createElement("div");
      box.style.background = `var(--${surface})`;
      document.body.append(box);
      for (const name of names) {
        const probe = document.createElement("span");
        probe.textContent = name;
        probe.style.color = `var(--status-${name})`;
        box.append(probe);
        out[`${name} on ${surface}`] = ratio(rgb(getComputedStyle(probe).color), rgb(getComputedStyle(box).backgroundColor));
      }
      box.remove();
    }
    return out;
  }, [...STATUS]);
}

test.describe("[TC-PDWEB-074] one font family and readable status colours, light and dark", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`in ${theme}: body, input and button use Pretendard`, async ({ page }) => {
      await mockAppearance(page, { theme, locale: "en" });
      await page.addInitScript((mode) => localStorage.setItem("mode-watcher-mode", mode), theme);
      await page.setViewportSize({ width: 1280, height: 900 });
      await ready(page, "/account");
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      for (const selector of ["body", "main input:not([type=hidden]):not([type=file])", "main button"]) {
        expect(await family(page, selector), selector).toMatch(/^"?Pretendard Variable"?,/);
      }
      // The family is a real face, not a name that silently falls back: the bundled file loaded.
      // U+AC00 is a Hangul syllable: loading it asks for the Korean face, not only the Latin one.
    expect(await page.evaluate(async () => (await document.fonts.load('13px "Pretendard Variable"', "\uAC00A")).length)).toBeGreaterThan(0);
    });

    test(`in ${theme}: the status colours and the attention badge clear 4.5:1`, async ({ page }) => {
      await mockAppearance(page, { theme, locale: "en" });
      await mockAttention(page, 1, theme);
      await page.setViewportSize({ width: 1280, height: 900 });
      // The host rows (and their badge) are in the terminal page's list.
      await ready(page, "/terminals");
      await openSidebar(page);
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);

      const ratios = await statusContrast(page);
      expect(Object.keys(ratios).sort()).toEqual(STATUS.flatMap((name) => [`${name} on background`, `${name} on card`]).sort());
      for (const [name, value] of Object.entries(ratios)) expect(value, name).toBeGreaterThanOrEqual(4.5);

      const badge = await paintOf(page, SURFACES.host);
      expect(badge, "the host row's waiting count").not.toBeNull();
      expect(badge!.figure).toBe("1");
      expect(badge!.ratio, `attention badge ${badge!.fg} on ${badge!.bg}`).toBeGreaterThanOrEqual(4.5);
      const attention = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.background = "var(--attention)";
        document.body.append(probe);
        const value = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return value;
      });
      // The badge is the token, not a palette colour that happens to look alike.
      expect(await page.locator(SURFACES.host).filter({ visible: true }).first().evaluate((el) => {
        const painted = [el, ...el.querySelectorAll("*")].find((node) => getComputedStyle(node).backgroundColor !== "rgba(0, 0, 0, 0)") ?? el;
        return getComputedStyle(painted).backgroundColor;
      })).toBe(attention);
    });
  }
});
