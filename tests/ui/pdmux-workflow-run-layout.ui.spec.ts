import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";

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

type Point = { x: number; y: number };

/** Where the question sits: under the trigger, in the main path's column, unless a test moves it. */
const MAIN_COLUMN: Point = { x: 0, y: 110 };

const definition = (name: string, askAt: Point = MAIN_COLUMN): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] }, position: askAt },
    { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: -140, y: 220 } },
    { id: "held", type: "delay", config: { ms: 1_000 }, position: { x: 140, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
    { id: "e3", from: "ask", to: "held", when: "hold" },
  ],
});

/**
 * Starts a run that waits on its question, and cleans the run, the workflow and the flag up. The definition is the
 * default one with its question at `shape`, or one the test builds itself (`asking`).
 */
async function withWaitingRun(request: APIRequestContext, body: (runId: string) => Promise<void>, shape: Point | ((name: string) => Record<string, unknown>) = MAIN_COLUMN): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const name = `run-layout-${Date.now().toString(36)}`;
    const created = await request.post("/api/workflows", { data: { definition: typeof shape === "function" ? shape(name) : definition(name, shape) } });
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
  now: '[data-testid="workflow-run-now"]',
  timeline: '[data-testid="workflow-run-timeline"]',
  side: '[data-testid="workflow-run-side"]',
  canvas: '[data-testid="workflow-run-canvas"]',
};

test("[TC-PDFLOW-049] a run's screen leads with its question and timeline, beside a 320px graph card that widens on request", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  // The question sits in a column to the right of the main path, where a 320px card at the readable zoom cuts it at
  // the right edge: the card opens on the step the run waits on and pans by the least distance that brings it in whole.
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
    // The first view is at the readable zoom, not a fit, and the step the run waits on is whole inside the card on open
    // (it was cut at the edge by 19px). The main path may be panned past the left edge to bring it in.
    const zoom = await page.locator('[data-testid="workflow-run-canvas"] .svelte-flow__viewport').evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
    expect(zoom, "the graph is fitted, not opened at the readable zoom").toBeCloseTo(0.75, 2);
    const opened = page.locator('[data-testid="workflow-run-canvas"] [data-testid="workflow-node"][data-node-id="ask"]');
    await expect.poll(async () => {
      const ask = (await opened.boundingBox())!;
      return ask.x >= box.canvas!.left && ask.x + ask.width <= box.canvas!.right && ask.y >= box.canvas!.top && ask.y + ask.height <= box.canvas!.bottom;
    }, { message: "the waiting step is not whole inside the graph card on open" }).toBe(true);
    // A step a person picks is panned whole into the card: another one first, then the one the run waits on.
    await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="start"]').click();
    await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="ask"]').click();
    const waiting = page.locator('[data-testid="workflow-run-canvas"] [data-testid="workflow-node"][data-node-id="ask"]');
    await expect.poll(async () => {
      const ask = (await waiting.boundingBox())!;
      return ask.x >= box.canvas!.left && ask.x + ask.width <= box.canvas!.right && ask.y >= box.canvas!.top && ask.y + ask.height <= box.canvas!.bottom;
    }, { message: "the picked waiting step is not panned whole into the graph card" }).toBe(true);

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
  }, { x: 560, y: 110 });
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
    // Nothing waits, so nothing is panned to: the graph opens from its top-left at the readable zoom, the main path from the card's left.
    const first = await page.locator('[data-testid="workflow-run-canvas"] [data-testid="workflow-node"]').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()).map((r) => ({ left: r.left, top: r.top })));
    expect(Math.min(...first.map((card) => card.left)), "a run with nothing waiting is panned: its main path is cut at the left").toBeGreaterThanOrEqual(seen.frame!.left);
    expect(Math.min(...first.map((card) => card.top)), "a run with nothing waiting is panned: its main path is cut at the top").toBeGreaterThanOrEqual(seen.frame!.top);
  });
});

/** The session the cancel's interrupt did not stop, as the run's pick would have recorded it. */
const HELD = { hostId: "00000000-0000-4000-8000-0000000c0de1", hostLabel: "build-1", backend: "native", sessionKey: "native-claude-work", sessionName: "claude-work" };

/**
 * A cancel that could not stop a session's coding CLI is said on the run's screen, in a
 * sentence that names the session, with the ways to open it (2026-12-13: an engine an older
 * agent started refused the interrupt; the run read "cancelled" and nothing else said so).
 *
 * ⚠ MOCKED: a run holding a real CLI on an old engine is not something this stack can make.
 * The run is real and is really cancelled; the browser's reads of it after the cancel carry
 * the pick and the interrupt's outcome as the engine records them. The first paint is the
 * server's and has neither, so the notice appearing is the page reading the run again.
 */
async function expectInterruptNotice(page: Page, runId: string, width: number): Promise<void> {
  await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await runInAnswer<{ run: { status: string; revision?: number; steps: Array<Record<string, unknown>>; changes?: Array<Record<string, unknown>> } }>(route, response);
    if (!body) return;
    if (body.run.status === "cancelled") {
      const at = new Date().toISOString();
      body.run.steps.push({
        id: "mock-pick", nodeId: "pick", nodeType: "session.pick", status: "succeeded", attempt: 1, branch: "success", code: null, message: null,
        output: HELD, hostId: HELD.hostId, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, finishedAt: at,
      });
      const interrupts = [{ hostId: HELD.hostId, sessionKey: HELD.sessionKey, outcome: "SESSION_ENGINE_UPDATE_REQUIRED" }];
      const changes = body.run.changes ?? [];
      const cancel = changes.find((change) => change.action === "cancel");
      if (cancel) cancel.interrupts = interrupts;
      else changes.push({ at, byId: "mock", byName: "mock", action: "cancel", revision: body.run.revision ?? 1, interrupts });
      body.run.changes = changes;
    }
    await route.fulfill({ response, json: body });
  });
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-run-interrupts")).toHaveCount(0);
  await page.getByTestId("workflow-run-cancel").click();
  await page.getByTestId("workflow-run-cancel-confirm-confirm").click();
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });

  const notice = page.getByTestId("workflow-run-interrupt");
  await expect(notice).toHaveCount(1);
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("data-miss", "engine");
  const text = page.getByTestId("workflow-run-interrupt-text");
  // A sentence that names the session and its host, never the engine's code. The names are
  // data, so this holds in either language the account reads.
  await expect(text).toContainText(HELD.sessionName);
  await expect(text).toContainText(HELD.hostLabel);
  expect(await text.innerText()).not.toMatch(/[A-Z]{2,}_[A-Z]|[{}]/);
  await expect(notice.getByTestId("workflow-session-actions")).toHaveAttribute("data-session", HELD.sessionName);

  await text.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`interrupt-${width}.png`) });
  const box = await rects(page, { ...RUN, notice: '[data-testid="workflow-run-interrupts"]', text: '[data-testid="workflow-run-interrupt-text"]' });
  expect(box.notice, "the notice has no box").not.toBeNull();
  expect(box.text, "the notice's sentence has no box").not.toBeNull();
  expect(box.text!.width).toBeGreaterThan(0);
  expect(box.text!.height).toBeGreaterThan(0);
  // Inside the run's main column and the screen, above the timeline.
  expect(box.notice!.left).toBeGreaterThanOrEqual(box.main!.left - 0.5);
  expect(box.notice!.right).toBeLessThanOrEqual(box.main!.right + 0.5);
  expect(box.notice!.right).toBeLessThanOrEqual(width);
  expect(box.text!.left).toBeGreaterThanOrEqual(box.notice!.left);
  expect(box.text!.right).toBeLessThanOrEqual(box.notice!.right);
  expect(box.notice!.bottom).toBeLessThanOrEqual(box.timeline!.top);
  const seen = await page.getByTestId("workflow-run-interrupt-text").evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, covered: !(hit && element.contains(hit)) };
  });
  // Not cut: the sentence fits its own box and nothing is drawn over it.
  expect(seen.scrollWidth, "the sentence is cut on the right").toBeLessThanOrEqual(seen.clientWidth + 1);
  expect(seen.scrollHeight, "the sentence is cut at the bottom").toBeLessThanOrEqual(seen.clientHeight + 1);
  expect(seen.covered, "something is drawn over the sentence").toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (width < 600) await expectTouchLinks(page);
}

/** On a touch screen each link in the notice is a fingertip target, apart from the others, inside the card. */
async function expectTouchLinks(page: Page): Promise<void> {
  const links = await page.getByTestId("workflow-session-actions").locator("button, a").evaluateAll((elements) =>
    elements.map((element) => { const r = element.getBoundingClientRect(); return { name: element.getAttribute("data-testid"), left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height }; }));
  const card = (await rects(page, { card: '[data-testid="workflow-run-interrupts"]' })).card!;
  expect(links.length, "the notice has no links").toBeGreaterThan(0);
  for (const link of links) {
    expect(link.height, `${link.name} is ${link.height}px high on touch`).toBeGreaterThanOrEqual(44);
    expect(link.left, `${link.name} leaves the card on the left`).toBeGreaterThanOrEqual(card.left - 0.5);
    expect(link.right, `${link.name} leaves the card on the right`).toBeLessThanOrEqual(card.right + 0.5);
    expect(link.bottom, `${link.name} leaves the card at the bottom`).toBeLessThanOrEqual(card.bottom + 0.5);
  }
  for (const [i, one] of links.entries()) {
    for (const other of links.slice(i + 1)) {
      const apart = one.right <= other.left + 0.5 || other.right <= one.left + 0.5 || one.bottom <= other.top + 0.5 || other.bottom <= one.top + 0.5;
      expect(apart, `${one.name} overlaps ${other.name}`).toBe(true);
    }
  }
}

test("[TC-PDFLOW-067] a cancel that could not stop a session's CLI says so on the run, naming the session", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, (runId) => expectInterruptNotice(page, runId, 1440));
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDFLOW-049] on a phone a run's screen is one column: the question, the step, the timeline, then the graph", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    // Beside the question another step is under way: the question has its own card, and the step's card is drawn for that one.
    const beside = (name: string): Record<string, unknown> => {
      const base = definition(name) as { nodes: unknown[]; edges: unknown[] };
      return {
        ...base,
        nodes: [...base.nodes, { id: "soak", type: "delay", config: { ms: 600_000 }, position: { x: 280, y: 110 } }],
        edges: [...base.edges, { id: "e4", from: "start", to: "soak", when: "success" }],
      };
    };
    await withWaitingRun(request, async (runId) => {
      await ready(page, `/workflows/runs/${runId}`);
      await expect(page.getByTestId("workflow-node")).toHaveCount(5);
      await expect(page.getByTestId("workflow-run-now")).toHaveAttribute("data-node-id", "soak");
      await page.screenshot({ path: test.info().outputPath("run-390.png") });
      const box = await rects(page, RUN);
      // Title and the run's buttons on one 44px row, the state under it: no third row.
      expect(box.header!.height, "the header takes more than two short rows").toBeLessThanOrEqual(80);
      // The question is on the first screen, right under the header.
      expect(box.approvals!.top - box.header!.bottom).toBeLessThanOrEqual(16);
      expect(box.approvals!.top).toBeLessThan(200);
      const order = [box.approvals!, box.now!, box.timeline!, box.canvas!].map((rect) => rect.top);
      expect(order, "not in the order question, step, timeline, graph").toEqual([...order].sort((a, b) => a - b));
      for (const rect of [box.main!, box.side!]) {
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(390);
      }
      expect(box.canvas!.width).toBeGreaterThan(300);
      await expect(page.getByTestId("workflow-run-graph-size")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }, beside);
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

  test("[TC-PDFLOW-067] on a phone a cancel that could not stop a session's CLI says so on the run", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withWaitingRun(request, (runId) => expectInterruptNotice(page, runId, 390));
  });
});

/**
 * ⚠ THE CARD OPENS WITH THE STEP THE RUN WAITS ON WHOLE INSIDE IT (2026-12-14: the step was cut 19px at the card's
 * right). A graph that fits at a readable zoom is shown whole; a bigger one opens at 75% from the main path's
 * top-left and is panned by the least distance that brings the waiting step in.
 */
const asking = (name: string, ask: { x: number; y: number }, far: boolean): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] }, position: ask },
    ...(far ? [{ id: "after", type: "delay", config: { ms: 1_000 }, position: { x: 900, y: 900 } }] : []),
  ],
  edges: [{ id: "e1", from: "start", to: "ask", when: "success" }, ...(far ? [{ id: "e2", from: "ask", to: "after", when: "ship" }] : [])],
});

const wholeInCard = async (page: Page, id: string): Promise<{ whole: boolean; detail: string }> =>
  page.evaluate((nodeId) => {
    const frame = document.querySelector('[data-testid="workflow-run-canvas"]')!.getBoundingClientRect();
    const node = document.querySelector(`[data-testid="workflow-node"][data-node-id="${nodeId}"]`)?.getBoundingClientRect();
    if (!node) return { whole: false, detail: `${nodeId} is not drawn` };
    const whole = node.left >= frame.left && node.right <= frame.right && node.top >= frame.top && node.bottom <= frame.bottom;
    return { whole, detail: `${nodeId} ${Math.round(node.left)}..${Math.round(node.right)} x ${Math.round(node.top)}..${Math.round(node.bottom)} in ${Math.round(frame.left)}..${Math.round(frame.right)} x ${Math.round(frame.top)}..${Math.round(frame.bottom)}` };
  }, id);

for (const [label, ask, far, both] of [
  ["a graph that fits is shown whole", { x: 0, y: 110 }, false, true],
  ["a waiting step far right and far down is whole inside the card", { x: 900, y: 700 }, true, false],
  ["a waiting step the main path's column can share the card with keeps both in view", { x: 170, y: 220 }, true, true],
] as const) {
  test(`[TC-PDFLOW-049] ${label}`, { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await withWaitingRun(request, async (runId) => {
        await ready(page, `/workflows/runs/${runId}`);
        await expect(page.getByTestId("workflow-node").first()).toBeVisible();
        await page.waitForTimeout(700);
        await page.screenshot({ path: test.info().outputPath(`opening-${width}-${label.slice(0, 12).replace(/\W/g, "-")}.png`) });
        const waiting = await wholeInCard(page, "ask");
        expect(waiting.whole, `the waiting step is cut at ${width}px: ${waiting.detail}`).toBe(true);
        if (both) {
          const first = await wholeInCard(page, "start");
          expect(first.whole, `the first step is out of view at ${width}px: ${first.detail}`).toBe(true);
        }
      }, (name) => asking(name, ask, far));
    }
  });
}
