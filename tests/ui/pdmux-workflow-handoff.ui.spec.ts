import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute } from "../helpers/pdmux-route";

/**
 * A run a hand-over ended: the run page says so with its own word in the attention colour,
 * shows the author's message and the step that led there, and offers continuing from a step
 * but never a retry or a skip in place. The editor draws no handle out of the hand-over card.
 *
 * Geometry, not presence: the hand-over section sits in the page column above the timeline, its
 * message wraps instead of overflowing, and nothing reaches past the screen's width.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const MESSAGE = "The number check failed. Look at the input, fix the issue by hand, and continue the run from the check.";

/** A check that cannot hold fails at `bad`, and its failure branch hands the run over. */
const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "bad", type: "condition", name: "Check the number", config: { left: "not a number", op: "gt", right: "1" }, position: { x: 0, y: 110 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: MESSAGE }, position: { x: 0, y: 220 } },
    { id: "done", type: "notify", name: "Say it went well", config: { title: "Checked" }, position: { x: 240, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "bad", when: "success" },
    { id: "e2", from: "bad", to: "person", when: "failure" },
    { id: "e3", from: "bad", to: "done", when: "true" },
  ],
});

async function withHandedOver(request: APIRequestContext, body: (workflowId: string, runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-handoff-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 })
      .toBe("handed-over");
    await body(workflowId, runId);
  } finally {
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

/**
 * The step's output box wraps between words, and a hand-over's detail shows neither the raw `from`
 * nor the message the card above already says. The output of the condition step is made long here
 * (a sentence of many short words) so a break inside a word can be told from a break between them.
 */
async function detailChecks(page: Page, runId: string, width: number): Promise<void> {
  await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = (await response.json()) as { run: { steps: Array<{ nodeId: string; output: Record<string, unknown> | null }> } };
    for (const step of body.run.steps) if (step.nodeId === "bad") step.output = { said: Array.from({ length: 30 }, (_, i) => `word${i}x`).join(" "), unbroken: "x".repeat(200) };
    await route.fulfill({ response, json: body });
  });
  await page.setViewportSize({ width, height: 844 });
  await ready(page, `/workflows/runs/${runId}`);
  await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="bad"]').click();
  const box = page.locator('[data-testid="workflow-step-output"] pre').first();
  await expect(box).toBeVisible();
  const broken = await box.evaluate((pre) => {
    const out: string[] = [];
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode() as Text;
    const text = node.textContent ?? "";
    for (const match of text.matchAll(/word\d+x/g)) {
      const range = document.createRange();
      range.setStart(node, match.index!);
      range.setEnd(node, match.index! + match[0].length);
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
      if (lines.size > 1) out.push(match[0]);
    }
    return { out, over: pre.scrollWidth > pre.clientWidth + 1 };
  });
  expect(broken.out, `a word is broken inside at ${width}px`).toEqual([]);
  expect(broken.over, `the output box scrolls sideways at ${width}px`).toBe(false);
  // The one word wider than the box does break, inside the box.
  const lone = page.locator('[data-testid="workflow-step-output"] pre').nth(1);
  expect(await lone.evaluate((pre) => pre.scrollWidth <= pre.clientWidth + 1), "a single long word runs past the box").toBe(true);
  await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="person"]').click();
  await expect(page.getByTestId("workflow-step-output")).toHaveCount(0);
}

async function runPage(page: Page, runId: string, width: number): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "handed-over");
  const section = page.getByTestId("workflow-run-handoff");
  await expect(section).toHaveAttribute("data-node-id", "person");
  await expect(page.getByTestId("workflow-run-handoff-message")).toHaveText(MESSAGE);
  await expect(page.getByTestId("workflow-run-handoff-from")).toContainText("Check the number");
  await page.screenshot({ path: test.info().outputPath(`handoff-${width}.png`), fullPage: true });

  // Its own word, in the attention colour: neither the success nor the danger chip.
  const chip = page.getByTestId("workflow-run-status");
  await expect(chip).toHaveAttribute("data-status", "handed-over");
  const chipClasses = await chip.evaluate((element) => element.innerHTML);
  expect(chipClasses).toMatch(/text-status-warning/);
  expect(chipClasses).not.toMatch(/text-status-success|text-status-danger/);
  await expect(page.locator('[data-testid="workflow-node"][data-node-id="person"] [data-testid="workflow-step-status"]')).toHaveAttribute("data-status", "handed-over");

  const box = await rects(page, {
    main: '[data-testid="workflow-run-main"]',
    section: '[data-testid="workflow-run-handoff"]',
    message: '[data-testid="workflow-run-handoff-message"]',
    timeline: '[data-testid="workflow-run-timeline"]',
  });
  for (const key of ["main", "section", "message", "timeline"] as const) expect(box[key], `${key} has no box`).not.toBeNull();
  expect(box.section!.left).toBeGreaterThanOrEqual(box.main!.left - 0.5);
  expect(box.section!.right).toBeLessThanOrEqual(box.main!.right + 0.5);
  expect(box.section!.bottom, "the hand-over is not above the timeline").toBeLessThanOrEqual(box.timeline!.top + 0.5);
  expect(box.message!.right, "the message runs past its section").toBeLessThanOrEqual(box.section!.right + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

  // On the step that led there: continue, never retry or skip.
  await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="bad"]').click();
  await expect(page.getByTestId("workflow-step-continue")).toBeVisible();
  await expect(page.getByTestId("workflow-step-retry")).toHaveCount(0);
  await expect(page.getByTestId("workflow-step-skip")).toHaveCount(0);
}

test("[TC-PDWEB-153] a handed-over run says so in its own word, with the message and the way on", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withHandedOver(request, async (workflowId, runId) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await runPage(page, runId, 1440);
    await page.setViewportSize({ width: 390, height: 844 });
    await runPage(page, runId, 390);
    for (const width of [390, 320]) await detailChecks(page, runId, width);

    // The list column keeps the name: the short word takes no more room than the longest word another status uses ("Needs attention"), so the name keeps at least as much.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/runs/${runId}`);
    const row = page.locator(`[data-pdmux-workflow="${workflowId}"]`);
    await expect(row).toBeVisible();
    const widths = await row.evaluate((element) => {
      const name = element.querySelector("span")!;
      const chip = element.querySelector("[data-pdmux-workflow-state]")!;
      const handed = name.getBoundingClientRect().width;
      const keep = chip.lastChild!.textContent;
      chip.lastChild!.textContent = "Needs attention";
      const failed = name.getBoundingClientRect().width;
      chip.lastChild!.textContent = keep;
      return { handed, failed, column: element.closest("[data-testid='workflow-list-column']")!.getBoundingClientRect().width };
    });
    expect(widths.handed, `the handed-over row leaves the name ${widths.handed}px, a needs-attention row ${widths.failed}px (column ${widths.column}px)`).toBeGreaterThanOrEqual(widths.failed - 0.5);

    // The editor: the hand-over card has no handle to draw a line out of it.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    const card = page.locator('.svelte-flow__node[data-id="person"]');
    await expect(card.locator('[data-testid="workflow-node"]')).toBeVisible();
    await expect(card.locator(".svelte-flow__handle.source")).toHaveCount(0);
    await expect(card.locator(".svelte-flow__handle.target")).toHaveCount(1);
  });
});
