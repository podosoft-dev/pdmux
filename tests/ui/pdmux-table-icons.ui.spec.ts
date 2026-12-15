import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openSettings } from "../helpers/shell";

/**
 * pdmux's own tables mark each column with its concept's icon (PodoKit's `DataTableColumn.icon`,
 * 2026-12-10 review): one icon per concept across the product, so `Calendar` is every date and
 * `CircleDot` every state. The icon is decoration — the label stays the header's name — and it
 * must not cost a column its label: a header that wraps or clips is worse than no icon.
 */

async function headers(table: Locator) {
  return table.locator("thead th").evaluateAll((cells) =>
    cells.map((cell) => {
      const text = (cell.textContent ?? "").trim();
      const icon = cell.querySelector("svg[data-label-icon]");
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT, { acceptNode: (node) => ((node.textContent ?? "").trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
      const label = walker.nextNode();
      const range = document.createRange();
      if (label) range.selectNodeContents(label);
      const lines = label ? new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size : 0;
      // The sort control, not a help hint beside the label (an icon button named by its aria-label).
      const sort = cell.querySelector("button:not([data-testid='info-hint'])");
      const control = (sort ?? cell) as HTMLElement;
      return {
        text,
        icon: icon ? { hidden: icon.getAttribute("aria-hidden"), width: Math.round(icon.getBoundingClientRect().width), right: icon.getBoundingClientRect().right } : null,
        labelLeft: label ? range.getBoundingClientRect().left : null,
        lines,
        clipped: control.scrollWidth > control.clientWidth + 1 || cell.scrollWidth > cell.clientWidth + 1,
        control: sort?.textContent?.trim() ?? null,
      };
    }),
  );
}

/** Every titled column but the actions one carries an icon, before a whole one-line label. */
async function expectIconHeaders(table: Locator, actions: string | null): Promise<void> {
  const cells = (await headers(table)).filter((cell) => cell.text && cell.text !== actions);
  expect(cells.length).toBeGreaterThan(1);
  for (const cell of cells) {
    expect(cell.icon, `${cell.text} has no icon`).not.toBeNull();
    expect(cell.icon!.hidden, `${cell.text}'s icon is read aloud`).toBe("true");
    expect(cell.icon!.width).toBe(14);
    expect(cell.icon!.right, `${cell.text}'s icon is not before its label`).toBeLessThanOrEqual(cell.labelLeft! + 0.5);
    expect(cell.lines, `${cell.text} wraps`).toBe(1);
    expect(cell.clipped, `${cell.text} is cut`).toBe(false);
    // The sort control is named by its words alone.
    if (cell.control !== null) expect(cell.control).toBe(cell.text);
  }
  if (actions) {
    const actionCell = (await headers(table)).find((cell) => cell.text === actions);
    expect(actionCell?.icon ?? null, "the actions column has an icon").toBeNull();
  }
}

async function open(page: Page, path: string): Promise<void> {
  await ready(page, path);
}

test.describe("[TC-PDWEB-066] pdmux's tables carry a header icon per concept", () => {
  for (const width of [1440, 1280]) {
    // The home page's session table is gone (2026-12 redesign): its sessions are a list now.
    test(`the workflow list at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, "/workflows");
      const workflows = page.locator("table").first();
      await expect(workflows.locator("thead th").first()).toBeVisible();
      const actions = (await workflows.locator("thead th").last().textContent())?.trim() ?? null;
      await expectIconHeaders(workflows, actions);
      await workflows.locator("thead").screenshot({ path: test.info().outputPath(`workflow-heads-${width}.png`) });
    });
  }

  test("the hosts page, and the access, AI program and HTTP connection tables in settings", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, "/hosts");
    const hosts = page.getByTestId("hosts-panel").locator("table").first();
    await expect(hosts.locator("thead th").nth(1)).toBeVisible();
    await expectIconHeaders(hosts, null);

    await openSettings(page, "access");
    const tokens = page.getByTestId("settings-content-access").locator("table").last();
    await expect(tokens.locator("thead th").first()).toBeVisible();
    await expectIconHeaders(tokens, null);

    await openSettings(page, "aiPrograms");
    const programs = page.getByTestId("settings-content-aiPrograms").locator("table").first();
    await expect(programs.locator("thead th").first()).toBeVisible();
    await expectIconHeaders(programs, null);

    await openSettings(page, "httpConnections");
    const connections = page.getByTestId("settings-content-httpConnections").locator("table").first();
    await expect(connections.locator("thead th").first()).toBeVisible();
    await expectIconHeaders(connections, null);
  });
});
