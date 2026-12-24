import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { startAfterEnabling } from "../helpers/workflows-switch";

/**
 * The workflow list's period and typical time, and a run's AI decision cost line.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive. The workflows are a manual
 * trigger and nothing else, so a run touches no host and ends at once. A stack reset holds no run older than a
 * day and no judge step can run here, so two answers are the real ones with one number changed (`route.fetch`):
 * the 30-day counts and a run's cost. The real paths behind them are the API's own tests (TC-PDFLOW-621 to 624).
 */

test.use({ viewport: { width: 1440, height: 900 } });

async function withWorkflows(request: APIRequestContext, body: (made: (name: string) => Promise<string>) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const ids: string[] = [];
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    await body(async (name) => {
      const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } } });
      expect(created.ok(), await created.text()).toBe(true);
      const id = ((await created.json()) as { id: string }).id;
      ids.push(id);
      return id;
    });
  } finally {
    for (const id of ids) await request.delete(`/api/workflows/${id}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

/** Starts a run and waits until it has ended. */
async function ranOnce(request: APIRequestContext, workflowId: string): Promise<string> {
  const response = await startAfterEnabling(request, workflowId, { inputs: {} });
  expect(response.ok(), await response.text()).toBe(true);
  const runId = ((await response.json()) as { run: { id: string } }).run.id;
  await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 }).toBe("succeeded");
  return runId;
}

const cellOf = (page: Page, workflowId: string) => page.getByRole("row").filter({ has: page.locator(`[data-testid="workflow-row-name"][data-workflow-id="${workflowId}"]`) }).getByTestId("workflow-row-7d");

test("[TC-PDWEB-352] the period moves the counts and the typical time, is remembered, and a workflow with no ended run says so", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await withWorkflows(request, async (made) => {
    const prefix = `numbers-${Date.now()}`;
    const ran = await made(`${prefix}-ran`);
    const idle = await made(`${prefix}-idle`);
    await ranOnce(request, ran);

    // The period is checked by the server too: anything but 1, 7 or 30 is a sentence, not a default.
    const refused = await request.get("/api/workflows?period=14");
    expect(refused.status()).toBe(400);
    expect(await refused.text()).toContain("1, 7 or 30 days");

    await ready(page, "/workflows");
    await page.getByTestId("workflows-search").fill(prefix);
    await expect(page.getByTestId("workflows-period-7")).toHaveAttribute("aria-pressed", "true");
    const ranCell = cellOf(page, ran);
    const idleCell = cellOf(page, idle);
    await expect(ranCell).toContainText("1");
    const weekTypical = ranCell.getByTestId("workflow-row-typical");
    await expect(weekTypical).toHaveText(/\d/);
    // No run ended: the row says so in words, and no number stands for it.
    await expect(idleCell.getByTestId("workflow-row-typical")).toBeVisible();
    await expect(idleCell).not.toHaveText(/\d/);

    // 30 days: the real answer with this workflow's numbers changed, so the cell shows the 30-day answer, not the list's.
    await page.route("**/api/workflows?period=30", async (route) => {
      const response = await fetchRoute(route);
      const body = (await response.json()) as { workflows: Array<{ id: string; outcomes: Record<string, unknown> }> };
      for (const workflow of body.workflows) if (workflow.id === ran) workflow.outcomes = { ...workflow.outcomes, succeeded: 5, medianDurationMs: 3_723_000 };
      await route.fulfill({ response, json: body });
    });
    const asked = page.waitForRequest((sent) => sent.url().includes("/api/workflows?period=30"));
    await page.getByTestId("workflows-period-30").click();
    await asked;
    await expect(page.getByTestId("workflows-period-30")).toHaveAttribute("aria-pressed", "true");
    await expect(ranCell).toContainText("5");
    await expect(ranCell.getByTestId("workflow-row-typical")).toHaveText(/1\D+02/);

    // Remembered on this device: a new load asks for 30 days again.
    const again = page.waitForRequest((sent) => sent.url().includes("/api/workflows?period=30"));
    await ready(page, "/workflows");
    await again;
    await page.getByTestId("workflows-search").fill(prefix);
    await expect(page.getByTestId("workflows-period-30")).toHaveAttribute("aria-pressed", "true");
    await expect(ranCell).toContainText("5");

    // One day, unfaked: the server's own answer for the day.
    // Wait for a read the route is still answering: it would put the 30-day numbers back after the click.
    await page.unrouteAll({ behavior: "wait" });
    const day = ((await (await request.get("/api/workflows?period=1")).json()) as { workflows: Array<{ id: string; outcomes: { days: number; succeeded: number } }> }).workflows.find((workflow) => workflow.id === ran);
    expect(day?.outcomes).toMatchObject({ days: 1, succeeded: 1 });
    await page.getByTestId("workflows-period-1").click();
    await expect(ranCell).not.toContainText("5");
    await expect(ranCell).toContainText("1");
    await expect(ranCell.getByTestId("workflow-row-typical")).toHaveText(/\d/);
  });
});

test("[TC-PDWEB-353] a run's page draws one cost line only when its AI decisions reported a cost", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await withWorkflows(request, async (made) => {
    const workflowId = await made(`cost-${Date.now()}`);
    const runId = await ranOnce(request, workflowId);
    // The real run has no judge step: the API says null and the page draws nothing.
    expect(((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { judgeCostUsd: unknown } }).run.judgeCostUsd).toBeNull();
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-run-elapsed")).toBeVisible();
    await expect(page.getByTestId("workflow-run-judge-cost")).toHaveCount(0);

    // The same run as if a judge step had reported a cost; the page reads it again when a workflow changes.
    await page.route(`**/api/workflows/runs/${runId}`, async (route) => {
      const response = await fetchRoute(route);
      const body = await runInAnswer<{ run: Record<string, unknown> }>(route, response);
      if (!body) return;
      await route.fulfill({ response, json: { ...body, run: { ...body.run, judgeCostUsd: 0.0423 } } });
    });
    const reread = page.waitForRequest((sent) => sent.url().endsWith(`/api/workflows/runs/${runId}`), { timeout: 20_000 });
    await ranOnce(request, workflowId);
    await reread;
    const line = page.getByTestId("workflow-run-judge-cost");
    await expect(line).toHaveCount(1);
    await expect(line).toContainText("0.0423");
  });
});
