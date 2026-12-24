import { devices, type APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { startAfterEnabling } from "../helpers/workflows-switch";

/**
 * The issue queue on screen: a run's subject, the run list's search by it, and the workflow
 * list's quiet numbers for how last week's runs ended.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive.
 * The workflow is a manual trigger and nothing else, so a run touches no host.
 */

const SUBJECT_A = "ACME-101";
const SUBJECT_B = "ACME-202";

async function startAbout(request: APIRequestContext, workflowId: string, key: string): Promise<string> {
  const response = await startAfterEnabling(request, workflowId, { inputs: {}, subject: key, subjectUrl: `https://tracker.example/browse/${key}` });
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
    const name = `queue-${Date.now()}`;
    const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } } });
    expect(created.ok(), await created.text()).toBe(true);
    workflowId = ((await created.json()) as { id: string }).id;
    const a = await startAbout(request, workflowId, SUBJECT_A);
    const b = await startAbout(request, workflowId, SUBJECT_B);
    expect(a).not.toBe(b);

    // The API filter is exact: one key, its runs only.
    const filtered = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}&subject=${SUBJECT_A}`)).json()) as { runs: Array<{ id: string; subject: { key: string } | null }> };
    expect(filtered.runs.map((run) => run.subject?.key)).toEqual([SUBJECT_A]);

    await ready(page, `/workflows/${workflowId}?tab=runs`);
    const rows = page.getByTestId("workflow-run-subject");
    await expect(rows).toHaveCount(2);

    // On a phone the subject has no column and goes under the status: the list is searched by it, so it must be seen.
    await page.setViewportSize({ width: 390, height: 844 });
    const inline = page.getByTestId("workflow-run-subject-inline");
    await expect(inline).toHaveCount(2);
    await expect(inline.first()).toBeVisible();
    await expect(rows.first()).toBeHidden();
    const inlineBox = await inline.first().boundingBox();
    expect(inlineBox && inlineBox.x >= 0 && inlineBox.x + inlineBox.width <= 390).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(inline.first()).toBeHidden();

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

    // A manual trigger alone ends at once, so there is nothing left to cancel. The list counts how the
    // runs ended, quietly (a number and a word, no colour class), and only what is not zero.
    await expect.poll(async () => {
      const listed = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs: Array<{ status: string }> };
      return listed.runs.filter((run) => run.status === "succeeded").length;
    }).toBe(2);
    await ready(page, "/workflows");
    await page.setViewportSize({ width: 1440, height: 900 });
    // This workflow's own row: the list is shared, and another spec's rows (or a cut-short cleanup) may sort first.
    await page.getByTestId("workflows-search").fill(name);
    const own = page.getByRole("row").filter({ has: page.locator(`[data-testid="workflow-row-name"][data-workflow-id="${workflowId}"]`) });
    await expect(own).toHaveCount(1);
    const cell = own.getByTestId("workflow-row-7d");
    await expect(cell).toBeVisible();
    await expect(cell).toContainText("2");
    expect(await cell.evaluate((element) => /text-status-/.test(element.className))).toBe(false);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDWEB-193] on a phone the run list names each run's issue under its status, and what is pressed is 44px", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
    const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
    let workflowId = "";
    try {
      expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
      const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name: `queue-phone-${Date.now()}`, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } } });
      expect(created.ok(), await created.text()).toBe(true);
      workflowId = ((await created.json()) as { id: string }).id;
      await startAbout(request, workflowId, SUBJECT_A);
      await ready(page, `/workflows/${workflowId}?tab=runs`);
      const inline = page.getByTestId("workflow-run-subject-inline");
      await expect(inline).toHaveCount(1);
      await expect(inline).toBeVisible();
      await expect(inline).toHaveText(SUBJECT_A);
      await page.screenshot({ path: test.info().outputPath("runs-390.png") });
      // Measured: what a finger presses is at least 44px high (a 1px rounding allowed).
      const refresh = await page.getByRole("button", { name: /refresh/i }).first().boundingBox();
      const link = await page.getByTestId("workflow-run-link").first().boundingBox();
      expect(refresh && refresh.height).toBeGreaterThanOrEqual(43);
      expect(link && link.height).toBeGreaterThanOrEqual(43);
    } finally {
      if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
      await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
    }
  });
});
