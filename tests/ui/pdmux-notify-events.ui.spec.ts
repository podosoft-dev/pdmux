import { PDMUX_NOTIFY_EVENTS } from "@pdmux/core";
import { ready } from "../helpers/pdmux-hydration";
import { expect, test } from "../helpers/pdmux-test";

/**
 * Beside PodoKit's Notifications tab, the pdmux events tab lists every event a rule can name,
 * with its default severity and when it is sent — read from the same catalogue the API
 * emits from, so a new event cannot ship without a line here. Measured with its data at a
 * desktop width and at 320px. On a phone the severity and description fold under the name:
 * three columns at 320px left the description behind a sideways scroll, which a width
 * check alone did not see — so the table's own overflow is measured too.
 */

type Geometry = {
  rows: number;
  event: number;
  description: number;
  folded: number;
  /** The tallest name over one line's height: above 1 means a name wrapped. */
  nameLines: number;
  columns: number;
  tableOverflow: number;
  pageOverflow: number;
};

async function measure(page: import("@playwright/test").Page): Promise<Geometry> {
  return page.getByTestId("pdmux-notify-events").evaluate((panel) => {
    const rows = [...panel.querySelectorAll("tbody tr")];
    const cells = [...(rows[0]?.querySelectorAll("td") ?? [])];
    const shown = cells.filter((cell) => getComputedStyle(cell).display !== "none");
    const folded = rows[0]?.querySelector('[data-testid="pdmux-notify-event-folded"]');
    const table = panel.querySelector("table");
    const scroller = table?.parentElement;
    return {
      rows: rows.length,
      event: cells[0]?.getBoundingClientRect().width ?? 0,
      description: cells[2] && getComputedStyle(cells[2]).display !== "none" ? cells[2].getBoundingClientRect().width : 0,
      folded: folded && getComputedStyle(folded).display !== "none" ? folded.getBoundingClientRect().height : 0,
      nameLines: Math.max(...[...panel.querySelectorAll('[data-testid="pdmux-notify-event-name"]')].map((name) =>
        name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight))),
      columns: shown.length,
      tableOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

test("[TC-PDNOTIFY-005] the pdmux events tab lists every event a rule can name, with its severity and when it is sent", async ({ page }) => {
  await ready(page, "/admin/settings");
  await page.getByRole("tab", { name: "pdmux events" }).click();
  const panel = page.getByTestId("pdmux-notify-events");
  await expect(panel.getByText("Events pdmux sends")).toBeVisible();

  const rows = panel.locator("tbody tr");
  await expect(rows).toHaveCount(PDMUX_NOTIFY_EVENTS.length);
  await expect(panel.getByTestId("pdmux-notify-event-name")).toHaveText(PDMUX_NOTIFY_EVENTS.map((entry) => entry.event), { useInnerText: true });
  await expect(rows.first().locator("td").nth(1)).toHaveText("Warning");
  await expect(rows.nth(PDMUX_NOTIFY_EVENTS.findIndex((entry) => entry.event === "host.offline")).locator("td").nth(1)).toHaveText("Critical");
  for (const [index] of PDMUX_NOTIFY_EVENTS.entries()) {
    // Every catalogue entry has its own sentence, not a missing key.
    await expect(rows.nth(index).locator("td").nth(2)).not.toHaveText(/^\s*$|notifyEvents\./);
  }

  const desktop = await measure(page);
  expect(desktop).toMatchObject({ rows: PDMUX_NOTIFY_EVENTS.length, columns: 3, folded: 0 });
  expect(desktop.event).toBeGreaterThan(100);
  expect(desktop.nameLines).toBeLessThan(1.5);
  expect(desktop.description).toBeGreaterThan(240);
  expect(desktop.tableOverflow).toBeLessThanOrEqual(0);
  expect(desktop.pageOverflow).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect.poll(async () => (await measure(page)).columns).toBe(1);
  const narrow = await measure(page);
  expect(narrow.folded).toBeGreaterThan(20);
  expect(narrow.event).toBeGreaterThan(200);
  expect(narrow.tableOverflow).toBeLessThanOrEqual(0);
  expect(narrow.pageOverflow).toBeLessThanOrEqual(0);
});
