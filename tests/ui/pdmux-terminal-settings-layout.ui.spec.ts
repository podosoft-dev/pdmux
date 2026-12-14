import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { inAnyLanguage, text } from "../helpers/catalogue";

/**
 * The terminal tab of the settings window. Measured before (2026-12-12, Chromium headless, dpr 1; the reported ~11px preview text was NOT reproduced, it computes and draws at 13px, so that part is a guard only):
 * the blink box was dimmed with no reason, and at 390px the font and size rows were 42px apart (an empty
 * status line between them) and the preview's long first line was cut at the card edge.
 */
for (const width of [1440, 390]) {
  test(`[TC-PDWEB-116] the terminal settings preview is true to size and the rows sit together at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await ready(page, "/terminals?preferences=terminal");
    const preview = page.getByTestId("terminal-preview");
    await expect(preview).toBeVisible();
    await expect(page.getByTestId("terminal-font-size")).toHaveValue("13");

    // The preview draws what the terminal draws: the configured size in the configured family.
    const drawn = await preview.evaluate((pre) => {
      const family = getComputedStyle(pre).fontFamily;
      const size = parseFloat(getComputedStyle(pre).fontSize);
      const span = pre.querySelector("span") as HTMLElement;
      const canvas = document.createElement("canvas").getContext("2d")!;
      canvas.font = `${size}px ${family.includes("monospace") && !family.includes('"') ? "monospace" : family}`;
      return { measured: span.getBoundingClientRect().width, expected: canvas.measureText(span.textContent ?? "").width, size };
    });
    expect(drawn.size).toBe(13);
    expect(Math.abs(drawn.measured - drawn.expected), `drawn ${drawn.measured}px, 13px text is ${drawn.expected}px`).toBeLessThan(1);

    // Nothing is cut at the right, and the size row follows the font row closely.
    const geo = await page.evaluate(() => {
      const pre = document.querySelector('[data-testid="terminal-preview"]') as HTMLElement;
      const rect = (selector: string) => (document.querySelector(selector) as HTMLElement).getBoundingClientRect();
      const fontBottom = Math.max(rect("#terminal-font").bottom, document.querySelector('[data-testid="terminal-fonts-load"]')?.getBoundingClientRect().bottom ?? 0);
      const label = document.querySelector('label[for="terminal-size"]') as HTMLElement;
      return { overflow: pre.scrollWidth - pre.clientWidth, labelGap: label.getBoundingClientRect().top - fontBottom, sameRow: Math.abs(rect("#terminal-font").top - rect("#terminal-size").top) < 4 };
    });
    expect(geo.overflow, "the preview is wider than its box").toBeLessThanOrEqual(0);
    if (width < 500) expect(geo.labelGap, `the size label starts ${geo.labelGap}px below the font row`).toBeLessThanOrEqual(28);
    else expect(geo.sameRow).toBe(true);

    // The dimmed blink box says why.
    const style = page.getByTestId("terminal-cursor");
    if (!inAnyLanguage((language) => text(language, "desktop.preferences.cursors.auto")).test((await style.textContent()) ?? "")) {
      await style.click();
      await page.getByRole("option", { name: inAnyLanguage((language) => text(language, "desktop.preferences.cursors.auto")) }).click();
    }
    await expect(page.getByTestId("terminal-cursor-blink")).toBeDisabled();
    await expect(page.getByTestId("terminal-cursor-blink-note")).toBeVisible();
  });
}
