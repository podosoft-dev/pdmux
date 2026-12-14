import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";

/**
 * The issue queue on screen: a run's subject, the run list's search by it, and the workflow
 * list's quiet numbers for how last week's runs ended.
 *
 * ⚠ NOT YET RUN. Written with the feature and meant to be run once, on a stack nobody is using
 * (it turns the server-wide workflows switch on and puts it back, so it is exclusive).
 * The workflow is a manual trigger and nothing else, so a run touches no host.
 */

const SUBJECT_A = "ACME-101";
const SUBJECT_B = "ACME-202";

async function startAbout(request: APIRequestContext, workflowId: string, key: string): Promise<string> {
  const response = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {}, subject: key, subjectUrl: `https://tracker.example/browse/${key}` } });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { run: { id: string } }).run.id;
}

test("[TC-PDWEB-193] the run list shows each run's subject, finds the runs about one issue, and the workflow list counts how runs ended", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name: `queue-${Date.now()}`, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } } });
    expect(created.ok(), await created.text()).toBe(true);
    workflowId = ((await created.json()) as { workflow: { id: string } }).workflow.id;
    const a = await startAbout(request, workflowId, SUBJECT_A);
    const b = await startAbout(request, workflowId, SUBJECT_B);
    expect(a).not.toBe(b);

    // The API filter is exact: one key, its runs only.
    const filtered = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}&subject=${SUBJECT_A}`)).json()) as { runs: Array<{ id: string; subject: { key: string } | null }> };
    expect(filtered.runs.map((run) => run.subject?.key)).toEqual([SUBJECT_A]);

    await ready(page, `/workflows/${workflowId}?tab=runs`);
    const rows = page.getByTestId("workflow-run-subject");
    await expect(rows).toHaveCount(2);

    // The search box: submit one key, only that run is left; the link opens the tracker.
    await page.getByTestId("workflow-runs-search").fill(SUBJECT_B);
    await page.getByTestId("workflow-runs-search-submit").click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(SUBJECT_B);
    await expect(rows.first().locator("a")).toHaveAttribute("href", `https://tracker.example/browse/${SUBJECT_B}`);
    await page.getByTestId("workflow-runs-search").fill("ACME-0");
    await page.getByTestId("workflow-runs-search-submit").click();
    await expect(rows).toHaveCount(0);

    // Measured, not only present: the search box and its button are a comfortable target and do not overlap.
    const box = await page.getByTestId("workflow-runs-search").boundingBox();
    const button = await page.getByTestId("workflow-runs-search-submit").boundingBox();
    expect(box && box.height).toBeGreaterThanOrEqual(32);
    expect(box && button && box.x + box.width <= button.x + 1).toBe(true);

    // The run page names its subject beside the state.
    await ready(page, `/workflows/runs/${a}`);
    await expect(page.getByTestId("workflow-run-subject")).toContainText(SUBJECT_A);

    // Cancel one: the list counts it, quietly (a number and a word, no colour class), and only what is not zero.
    expect((await request.post(`/api/workflows/runs/${b}/cancel`, { data: {} })).ok()).toBe(true);
    await ready(page, "/workflows");
    await page.setViewportSize({ width: 1440, height: 900 });
    const cell = page.locator(`[data-testid="workflow-row-7d"]`).first();
    await expect(cell).toBeVisible();
    await expect(cell).toContainText("1");
    expect(await cell.evaluate((element) => /text-status-/.test(element.className))).toBe(false);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
