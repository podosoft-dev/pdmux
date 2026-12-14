import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The coding CLI access tab of the settings window. Measured before (2026-12-12, Chromium headless):
 * at 1440px the permission label sat 5px below its neighbours (its help button made the row taller)
 * and its select 10px below theirs; at 390px the three code blocks scrolled sideways inside their
 * boxes, so the endpoint and the config were cut at the right edge.
 */
for (const width of [1440, 390]) {
  test(`[TC-PDWEB-117] the access tab lines its form up and shows its code in full at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await ready(page, "/terminals?preferences=access");
    await expect(page.getByTestId("mcp-token-form")).toBeVisible();

    const geo = await page.evaluate(() => {
      const top = (selector: string) => Math.round((document.querySelector(selector) as HTMLElement).getBoundingClientRect().top);
      const code = ["mcp-token-endpoint", "mcp-token-config", "mcp-token-config-claude"].map((id) => {
        const pre = document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
        return { id, cut: pre.scrollWidth - pre.clientWidth };
      });
      return {
        labels: ["token-label", "token-expiry", "token-tier"].map((id) => top(`label[for="${id}"]`)),
        fields: ["#token-label", "#token-expiry", "#token-tier"].map(top),
        code,
      };
    });
    for (const block of geo.code) expect(block.cut, `${block.id} is cut by ${block.cut}px`).toBeLessThanOrEqual(0);
    if (width >= 640) {
      expect(new Set(geo.labels).size, `the labels start at ${geo.labels.join(", ")}`).toBe(1);
      expect(new Set(geo.fields).size, `the fields start at ${geo.fields.join(", ")}`).toBe(1);
    }

    // The button that issues the token can be scrolled fully into view above the window's footer.
    const create = page.getByTestId("mcp-token-create");
    await create.scrollIntoViewIfNeeded();
    const [button, footer] = await Promise.all([create.boundingBox(), page.getByTestId("settings-footer").boundingBox()]);
    expect(button!.y + button!.height, "the issue button is hidden behind the footer").toBeLessThanOrEqual(footer!.y);
  });
}
