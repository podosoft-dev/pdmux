import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A run's clean-up: after the run fails, its clean-up graph runs in the same run, and the run
 * page lists it as its own group under the timeline, with its own outcome word and a quiet
 * button to stop it. In the editor the clean-up is a second root the tidy-up stands in its
 * own column right of the main graph, and the add menu after a clean-up step lists only the
 * kinds a clean-up runs.
 *
 * Geometry, not presence: the group sits below the timeline and inside the page column, its
 * head is one line, the stop button is apart from the outcome (44px on touch), and no
 * clean-up card or line reaches into the main graph's column.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** A note, then a check that cannot hold: the run fails at `bad`. Its clean-up waits a minute, then notes it. */
const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "note", type: "delay", name: "Wait a moment", config: { ms: 1_000 }, position: { x: 0, y: 110 } },
    { id: "bad", type: "condition", name: "Check the number", config: { left: "not a number", op: "gt", right: "1" }, position: { x: 0, y: 220 } },
    // Where the editor's tidy-up puts a clean-up: a column of its own right of the main graph, its entry level with the trigger.
    { id: "clean", type: "cleanup.start", config: { when: "both", timeoutSec: 120 }, position: { x: 300, y: 0 } },
    { id: "hold", type: "delay", name: "Hold the host", config: { ms: 60_000 }, position: { x: 300, y: 110 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "note", when: "success" },
    { id: "e2", from: "note", to: "bad", when: "success" },
    { id: "c1", from: "clean", to: "hold", when: "success" },
  ],
});

const CLEANUP_KINDS = ["claim.check", "condition", "delay", "host.exec", "http.request", "issue.get", "issue.move", "issue.update", "notify", "subject.set"];

type RunBody = { run: { id: string; status: string; cleanup?: { status: string } } };

/** A failed run of `definition` whose clean-up is running; stops it, then removes the workflow and puts the flag back. */
async function withCleanupRunning(request: APIRequestContext, body: (workflowId: string, runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-cleanup-${Date.now().toString(36)}`) } });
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
      .poll(async () => {
        const { run } = (await (await request.get(`/api/workflows/runs/${runId}`)).json()) as RunBody;
        return `${run.status}/${run.cleanup?.status}`;
      }, { timeout: 20_000 })
      .toBe("failed/running");
    await body(workflowId, runId);
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cleanup/stop`, { data: {} });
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

function apart(one: Rect, other: Rect): boolean {
  return one.right <= other.left + 0.5 || other.right <= one.left + 0.5 || one.bottom <= other.top + 0.5 || other.bottom <= one.top + 0.5;
}

/** The run page: the clean-up's group under the timeline, its one-line head, stopping it. */
async function runPage(page: Page, runId: string, width: number, touch: boolean): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  const group = page.getByTestId("workflow-run-cleanup");
  await expect(group).toHaveAttribute("data-outcome", "running");
  await group.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-running.png`), fullPage: true });

  // The run's own timeline does not list the clean-up's steps; the group does.
  await expect(page.getByTestId("workflow-run-timeline").locator('[data-testid="workflow-timeline-entry"][data-node-id="hold"]')).toHaveCount(0);
  await expect(group.locator('[data-testid="workflow-timeline-entry"][data-node-id="hold"]')).toBeVisible();

  const box = await rects(page, {
    main: '[data-testid="workflow-run-main"]',
    timeline: '[data-testid="workflow-run-timeline"]',
    group: '[data-testid="workflow-run-cleanup"]',
    title: "#workflow-run-cleanup-title",
    outcome: '[data-testid="workflow-run-cleanup-outcome"]',
    stop: '[data-testid="workflow-run-cleanup-stop"]',
    row: '[data-testid="workflow-run-cleanup"] [data-testid="workflow-timeline-entry"]',
  });
  for (const key of ["group", "title", "outcome", "stop", "row"] as const) expect(box[key], `${key} has no box`).not.toBeNull();
  // Below the timeline, inside the page's column.
  expect(box.group!.top, "the clean-up is not below the timeline").toBeGreaterThanOrEqual(box.timeline!.bottom - 0.5);
  expect(box.group!.left).toBeGreaterThanOrEqual(box.main!.left - 0.5);
  expect(box.group!.right).toBeLessThanOrEqual(box.main!.right + 0.5);
  // One head line: the title, the outcome word and the button side by side, none drawn over another.
  expect(apart(box.title!, box.outcome!), "the outcome is drawn over the title").toBe(true);
  expect(apart(box.outcome!, box.stop!), "the stop button is drawn over the outcome").toBe(true);
  expect(Math.abs(box.title!.top + box.title!.height / 2 - (box.stop!.top + box.stop!.height / 2)), "the head wraps").toBeLessThanOrEqual(4);
  expect(box.outcome!.height, "the outcome word wraps").toBeLessThanOrEqual(24);
  expect(box.row!.top, "the clean-up's steps are above its head").toBeGreaterThanOrEqual(box.stop!.bottom - 0.5);
  if (touch) expect(box.stop!.height, "the stop button is under 44px on touch").toBeGreaterThanOrEqual(44);
  else expect(box.stop!.height, "the stop button is taller than one line").toBeLessThanOrEqual(36);
  // Quiet: an outline button, and the outcome word in the muted colour while it runs.
  expect(await page.getByTestId("workflow-run-cleanup-stop").evaluate((element) => element.className)).not.toMatch(/bg-primary\b|bg-destructive\b/);
  expect(await page.getByTestId("workflow-run-cleanup-outcome").evaluate((element) => element.className)).not.toMatch(/text-status-danger/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

  // Stopping it: a confirmation, then the group says so and the run's own status is unchanged.
  await page.getByTestId("workflow-run-cleanup-stop").click();
  await expect(page.getByTestId("workflow-run-cleanup-stop-confirm")).toBeVisible();
  await page.getByTestId("workflow-run-cleanup-stop-confirm-confirm").click();
  await expect(group).toHaveAttribute("data-outcome", "cancelled");
  await expect(page.getByTestId("workflow-run-cleanup-stop")).toHaveCount(0);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-stopped.png`), fullPage: true });
}

/** The unsaved-changes chip floats over the canvas on a phone: it is not drawn on any card's box, with the node panel open or shut. */
async function chipClearOfCards(page: Page): Promise<void> {
  const seen = await page.evaluate(() => {
    const box = (element: Element): { left: number; top: number; right: number; bottom: number } => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
    const chip = document.querySelector('[data-testid="workflow-dirty"]');
    return { chip: chip ? box(chip) : null, cards: Array.from(document.querySelectorAll('[data-testid="workflow-node"]')).map((card) => ({ id: card.getAttribute("data-node-id") ?? "", ...box(card) })) };
  });
  if (!seen.chip) return;
  for (const card of seen.cards) {
    const apartFrom = seen.chip.right <= card.left || card.right <= seen.chip.left || seen.chip.bottom <= card.top || card.bottom <= seen.chip.top;
    expect(apartFrom, `the unsaved chip is drawn over the card ${card.id}: chip ${JSON.stringify(seen.chip)}, card ${JSON.stringify(card)}`).toBe(true);
  }
}

/** The editor: the tidy-up stands the clean-up right of the main graph; the add menu after it lists its kinds only. */
async function editor(page: Page, workflowId: string, width: number, touch: boolean): Promise<void> {
  await ready(page, `/workflows/${workflowId}`);
  await expect(page.getByTestId("workflow-node")).toHaveCount(5);
  await page.getByTestId("workflow-tidy").click();
  await page.getByTestId("workflow-fit").click();
  await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-editor.png`) });
  if (touch) await chipClearOfCards(page);
  const cards = await page.getByTestId("workflow-node").evaluateAll((elements) =>
    elements.map((element) => { const r = element.getBoundingClientRect(); return { id: element.getAttribute("data-node-id") ?? "", cleanup: element.getAttribute("data-cleanup") === "true", left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }));
  const main = cards.filter((card) => !card.cleanup);
  const cleanup = cards.filter((card) => card.cleanup);
  expect(cleanup.map((card) => card.id).sort()).toEqual(["clean", "hold"]);
  const mainRight = Math.max(...main.map((card) => card.right));
  for (const card of cleanup) expect(card.left, `${card.id} reaches into the main graph's column`).toBeGreaterThan(mainRight);
  // The entry is a root at the top, like the trigger; its step stands under it.
  const at = new Map(cards.map((card) => [card.id, card] as const));
  expect(Math.abs(at.get("clean")!.top - at.get("start")!.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(at.get("hold")!.left - at.get("clean")!.left)).toBeLessThanOrEqual(1);
  // The clean-up's line stays in its own column.
  const line = await page.locator('.svelte-flow__edge[data-id="c1"] path.svelte-flow__edge-path').first().evaluate((path) => { const r = path.getBoundingClientRect(); return { left: r.left, right: r.right }; });
  expect(line.left, "the clean-up's line reaches into the main graph's column").toBeGreaterThan(mainRight);

  // After a clean-up step, the add menu lists the kinds a clean-up runs and nothing else; the entry is not offered again.
  await page.locator('[data-testid="workflow-node"][data-node-id="hold"]').click();
  if (touch) {
    await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
    await page.waitForTimeout(600);
    await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-panel.png`) });
    await chipClearOfCards(page);
  }
  await page.getByTestId("workflow-add-node").click();
  const menu = page.getByTestId("workflow-add-node-menu");
  await expect(menu.getByTestId("workflow-palette-cleanup-note")).toBeVisible();
  const kinds = await menu.getByTestId("workflow-palette-item").evaluateAll((elements) => elements.map((element) => element.getAttribute("data-node-type") ?? ""));
  expect(kinds.sort()).toEqual(CLEANUP_KINDS);
  if (touch) {
    for (const height of await menu.getByTestId("workflow-palette-item").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height))) {
      expect(height, "a menu entry is under 44px on touch").toBeGreaterThanOrEqual(44);
    }
  }
  const menuBox = (await rects(page, { menu: '[data-testid="workflow-add-node-menu"]' })).menu!;
  expect(menuBox.right).toBeLessThanOrEqual(width);
  await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-add-menu.png`) });
  await page.keyboard.press("Escape");
}

test("[TC-PDWEB-145] a run's clean-up is its own quiet group under the timeline, and the editor stands it apart", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withCleanupRunning(request, async (workflowId, runId) => {
    await runPage(page, runId, 1440, false);
    await editor(page, workflowId, 1440, false);
  });
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDWEB-146] on a phone the clean-up's stop button and add menu are 44px and fit the screen", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(120_000);
    await withCleanupRunning(request, async (workflowId, runId) => {
      await runPage(page, runId, 390, true);
      await editor(page, workflowId, 390, true);
    });
  });
});

/** A failed run whose clean-up ends the way `hold` and `timeoutSec` make it; `body` reads its page. */
async function withCleanupEnding(request: APIRequestContext, holdMs: number, timeoutSec: number, ends: string, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const named = definition(`run-cleanup-${ends}-${Date.now().toString(36)}`) as { nodes: Array<{ id: string; config: Record<string, unknown> }> };
    for (const node of named.nodes) {
      if (node.id === "clean") node.config.timeoutSec = timeoutSec;
      if (node.id === "hold") node.config.ms = holdMs;
    }
    const created = await request.post("/api/workflows", { data: { definition: named } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as RunBody).run.cleanup?.status, { timeout: 40_000, intervals: [1_000] }).toBe(ends);
    await body(runId);
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cleanup/stop`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

/** The clean-up group after it ended: the outcome in words, no stop control, and a sentence for the step it cut short, never the engine's code. */
async function endedGroup(page: Page, runId: string, width: number, outcome: string): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  const group = page.getByTestId("workflow-run-cleanup");
  await expect(group).toHaveAttribute("data-outcome", outcome);
  await group.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`cleanup-${width}-${outcome}.png`), fullPage: true });
  await expect(page.getByTestId("workflow-run-cleanup-stop")).toHaveCount(0);
  if (outcome === "timed-out") {
    const row = group.locator('[data-testid="workflow-timeline-entry"][data-node-id="hold"]');
    await expect(row).toContainText("The clean-up ran out of time.");
    // The step in focus says the same sentence, and neither draws an engine code.
    await row.click();
    const message = page.getByTestId("workflow-step-message");
    await expect(message).toContainText("The clean-up ran out of time.");
    for (const text of [await row.innerText(), await message.innerText(), await group.innerText()]) expect(text, "an engine code is drawn").not.toMatch(/CLEANUP_[A-Z_]+/);
  }
  // A word that is only read out (`sr-only`, one pixel: the success chip's, on a phone) is not drawn, so it is not cut either.
  const cut = await group.evaluate((element) => Array.from(element.querySelectorAll("*")).filter((node) => node instanceof HTMLElement && node.clientWidth > 1 && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).textOverflow !== "ellipsis").map((node) => node.outerHTML.slice(0, 120)));
  expect(cut, "something in the clean-up group is cut").toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

test("[TC-PDWEB-145] a clean-up that ran out of time says so in a sentence, and one that finished has no stop button", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withCleanupEnding(request, 1_000, 60, "succeeded", (runId) => endedGroup(page, runId, 1440, "succeeded"));
  await withCleanupEnding(request, 60_000, 10, "timed-out", (runId) => endedGroup(page, runId, 1440, "timed-out"));
});

test.describe("on a phone, after the clean-up ended", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDWEB-146] on a phone a clean-up that ran out of time says so in a sentence, and the group fits the screen", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(150_000);
    await withCleanupEnding(request, 60_000, 10, "timed-out", (runId) => endedGroup(page, runId, 390, "timed-out"));
  });
});
