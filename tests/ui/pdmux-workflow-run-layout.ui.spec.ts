import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";

/**
 * A run's screen reads in the order a person needs it (2026-12 redesign): the question it
 * waits on and the timeline first, the graph a 320px card beside them that can be widened.
 * The graph once took the page's width and pushed the answer under it; on a phone the person
 * scrolled past the whole graph to reach the question.
 *
 * Below the shell's phone width the page is one column: the questions, the step, the
 * timeline, then the graph.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
    { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: -140, y: 220 } },
    { id: "held", type: "delay", config: { ms: 1_000 }, position: { x: 140, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
    { id: "e3", from: "ask", to: "held", when: "hold" },
  ],
});

/** Starts a run that waits on its question, and cleans the run, the workflow and the flag up. */
async function withWaitingRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-layout-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    // The switch reaches the run endpoint a moment after the settings answer (measured: a
    // start right after the PUT was refused with WORKFLOWS_DISABLED once in two).
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string }> } }).run.steps.find((step) => step.nodeId === "ask")?.status, { timeout: 20_000 })
      .toBe("waiting");
    await body(runId);
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rects(page: Page, ids: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((selectors) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(selectors)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box && (box.width > 0 || box.height > 0) ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, ids);
}

const RUN = {
  page: '[data-testid="workflow-run-page"]',
  header: '[data-testid="workflow-run-header"]',
  main: '[data-testid="workflow-run-main"]',
  approvals: '[data-testid="workflow-run-approvals"]',
  step: '[data-testid="workflow-run-step"]',
  timeline: '[data-testid="workflow-run-timeline"]',
  side: '[data-testid="workflow-run-side"]',
  canvas: '[data-testid="workflow-run-canvas"]',
};

test("[TC-PDFLOW-049] a run's screen leads with its question and timeline, beside a 320px graph card that widens on request", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, async (runId) => {
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    await page.waitForTimeout(400);
    await page.screenshot({ path: test.info().outputPath("run-1440.png") });
    const box = await rects(page, RUN);
    // One 48px header row.
    expect(Math.round(box.header!.height)).toBe(48);
    // The answer is the first thing in the main column, at the top of the page.
    expect(box.approvals!.top - box.header!.bottom).toBeLessThanOrEqual(24);
    expect(box.approvals!.left).toBe(box.main!.left);
    expect(box.timeline!.top).toBeGreaterThan(box.approvals!.top);
    // The graph is a 320px card on the right, beside them, not above them.
    expect(Math.round(box.side!.width)).toBe(320);
    expect(box.side!.left).toBeGreaterThanOrEqual(box.main!.right);
    expect(Math.abs(box.side!.top - box.main!.top)).toBeLessThanOrEqual(1);
    expect(box.canvas!.height).toBeGreaterThanOrEqual(300);
    expect(box.main!.width).toBeGreaterThan(box.side!.width);
    // The graph opens readable rather than shrunk, so the step the run waits on is panned into the card.
    const ask = await page.locator('[data-testid="workflow-node"][data-node-id="ask"]').boundingBox();
    expect(ask!.x, "the waiting step is not in the graph card").toBeGreaterThanOrEqual(box.canvas!.left);
    expect(ask!.x + ask!.width, "the waiting step is not in the graph card").toBeLessThanOrEqual(box.canvas!.right);

    // Enlarged, the graph takes the page's width above the rest, and shrinks back.
    const size = page.getByTestId("workflow-run-graph-size");
    await size.click();
    await expect(size).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(400);
    await page.screenshot({ path: test.info().outputPath("run-1440-wide.png") });
    const wide = await rects(page, RUN);
    expect(wide.canvas!.width).toBeGreaterThan(box.main!.width);
    expect(wide.canvas!.height).toBeGreaterThan(box.canvas!.height);
    expect(wide.side!.bottom).toBeLessThanOrEqual(wide.main!.top);
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    await size.click();
    await expect(size).toHaveAttribute("aria-pressed", "false");
    expect(Math.round((await rects(page, { side: RUN.side })).side!.width)).toBe(320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  });
});

/** Starts a two-node run whose condition fails, and cleans up as `withWaitingRun` does. */
async function withFailedRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", {
      data: {
        definition: {
          schema: "pdmux.workflow/v1",
          name: `run-failed-${Date.now().toString(36)}`,
          inputs: [],
          nodes: [
            { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
            { id: "bad", type: "condition", config: { left: "not a number", op: "gt", right: "1" }, position: { x: 0, y: 110 } },
          ],
          edges: [{ id: "e1", from: "start", to: "bad", when: "success" }],
        },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 }).toBe("failed");
    await body(runId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

/** The failed node's card lies inside the graph card's box. */
async function failedCardInGraph(page: Page): Promise<{ card: Rect | null; frame: Rect | null; viewport: string | null }> {
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  await expect(page.getByTestId("workflow-node")).toHaveCount(2);
  await page.waitForTimeout(600);
  const box = await rects(page, { card: '[data-testid="workflow-node"][data-node-id="bad"]', frame: RUN.canvas });
  const viewport = await page.locator(".svelte-flow__viewport").getAttribute("style");
  return { card: box.card, frame: box.frame, viewport };
}

/**
 * Before the graph is drawn (the server's page, here with scripts off) its card says so: it
 * showed an empty canvas at 100%, which read as a run without a graph (2026-12 review).
 */
async function expectDrawingLine(page: Page, runId: string, width: number): Promise<void> {
  const still = await page.context().browser()!.newContext({ storageState: await page.context().storageState(), javaScriptEnabled: false, viewport: { width, height: 844 } });
  try {
    const first = await still.newPage();
    await first.goto(new URL(`/workflows/runs/${runId}`, test.info().project.use.baseURL).toString());
    await first.screenshot({ path: test.info().outputPath(`failed-${width}-first-paint.png`), fullPage: true });
    await expect(first.getByTestId("workflow-run-canvas").getByTestId("workflow-canvas-loading"), "the graph card is an empty canvas until scripts run").toBeVisible();
    await expect(first.getByTestId("workflow-run-canvas").getByTestId("workflow-canvas-zoom")).toHaveCount(0);
  } finally {
    await still.close();
  }
}

const inside = (card: Rect | null, frame: Rect | null): boolean =>
  !!card && !!frame && card.left >= frame.left - 0.5 && card.right <= frame.right + 0.5 && card.top >= frame.top - 0.5 && card.bottom <= frame.bottom + 0.5;

test("[TC-PDFLOW-051] the graph card of a failed two-node run shows the failed node", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withFailedRun(request, async (runId) => {
    await expectDrawingLine(page, runId, 1440);
    await ready(page, `/workflows/runs/${runId}`);
    const seen = await failedCardInGraph(page);
    await page.screenshot({ path: test.info().outputPath("failed-1440.png") });
    expect(inside(seen.card, seen.frame), `the failed node is not in the graph card: ${JSON.stringify(seen)}`).toBe(true);
  });
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDFLOW-049] on a phone a run's screen is one column: the question, the step, the timeline, then the graph", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withWaitingRun(request, async (runId) => {
      await ready(page, `/workflows/runs/${runId}`);
      await expect(page.getByTestId("workflow-node")).toHaveCount(4);
      await page.screenshot({ path: test.info().outputPath("run-390.png") });
      const box = await rects(page, RUN);
      // Title and the run's buttons on one 44px row, the state under it: no third row.
      expect(box.header!.height, "the header takes more than two short rows").toBeLessThanOrEqual(80);
      // The question is on the first screen, right under the header.
      expect(box.approvals!.top - box.header!.bottom).toBeLessThanOrEqual(16);
      expect(box.approvals!.top).toBeLessThan(200);
      const order = [box.approvals!, box.step!, box.timeline!, box.canvas!].map((rect) => rect.top);
      expect(order, "not in the order question, step, timeline, graph").toEqual([...order].sort((a, b) => a - b));
      for (const rect of [box.main!, box.side!]) {
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(390);
      }
      expect(box.canvas!.width).toBeGreaterThan(300);
      await expect(page.getByTestId("workflow-run-graph-size")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    });
  });

  test("[TC-PDFLOW-051] on a phone the graph card of a failed two-node run shows the failed node", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withFailedRun(request, async (runId) => {
      await expectDrawingLine(page, runId, 390);
      await ready(page, `/workflows/runs/${runId}`);
      await page.getByTestId("workflow-run-canvas").scrollIntoViewIfNeeded();
      const seen = await failedCardInGraph(page);
      await page.screenshot({ path: test.info().outputPath("failed-390.png") });
      expect(inside(seen.card, seen.frame), `the failed node is not in the graph card: ${JSON.stringify(seen)}`).toBe(true);
    });
  });
});
