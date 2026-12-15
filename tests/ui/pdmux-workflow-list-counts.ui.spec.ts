import type { Browser } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * [TC-PDWEB-380] The workflow list has one column of run counts, the period's (1, 7 or 30 days; runs that only
 * checked are left out, its help says so), and the name has the width the last day's own column took.
 */

const LONG_NAME = "Draft the release notes and have them reviewed, a long workflow name";

async function look(browser: Browser, baseURL: string | undefined, e2eState: string, width: number, height: number) {
  const context = await browser.newContext({ baseURL, storageState: e2eState, viewport: { width, height } });
  await context.addCookies([{ name: "locale", value: "ko", url: baseURL! }]);
  return { page: await context.newPage(), close: () => context.close() };
}

test("[TC-PDWEB-380] the workflow list counts runs in one column, and the name has the room", async ({ browser, baseURL, e2eState, request }) => {
  const created = await request.post("/api/workflows", {
    data: { definition: { schema: "pdmux.workflow/v1", name: `${LONG_NAME} ${Date.now().toString(36).slice(-4)}`, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
  });
  expect(created.status(), await created.text()).toBe(201);
  const id = ((await created.json()) as { id: string }).id;
  const { page, close } = await look(browser, baseURL, e2eState, 1440, 900);
  try {
    await ready(page, "/workflows");
    const table = page.getByTestId("workflows-table");
    const row = page.locator("tr").filter({ has: page.locator(`[data-testid="workflow-row-name"][data-workflow-id="${id}"]`) });
    await expect(row).toHaveCount(1);
    // Name, trigger, on, last run, ended runs, owner, actions: the last day's own column is gone, and its zeros with it.
    await expect(table.locator("thead th")).toHaveCount(7);
    await expect(row.getByTestId("workflow-row-24h")).toHaveCount(0);
    await expect(row.getByTestId("workflow-row-7d")).not.toContainText("0");
    // The room it took is the name's: 151 px with both columns (measured 2026-12-15 at 1440, Korean, Chromium).
    const width = await row.getByTestId("workflow-row-name").evaluate((link) => link.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(220);
  } finally {
    await close();
    await request.delete(`/api/workflows/${id}`);
  }
});
