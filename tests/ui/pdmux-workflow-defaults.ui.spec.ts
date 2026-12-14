import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * Default branches: the editor draws no line for one, marks the card that takes it, lists it in
 * the card's panel and edits it as a row in the workflow's settings; a run's graph draws the one
 * it took, dotted and named, around the cards.
 *
 * Geometry, not presence: the mark stays inside its card's title row, the settings row fits its
 * section at a phone's width, and the dotted line passes through no card.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** A check that cannot hold fails at `bad`; nothing is drawn for that, every step's default hands it over. */
const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "bad", type: "condition", name: "Check the number", config: { left: "not a number", op: "gt", right: "1" }, position: { x: 0, y: 128 } },
    { id: "done", type: "notify", name: "Say it went well", config: { title: "Checked" }, position: { x: 0, y: 256 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: "Look at the input" }, position: { x: 288, y: 384 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "bad", when: "success" },
    { id: "e2", from: "bad", to: "done", when: "true" },
  ],
  defaults: { any: { failure: "person" } },
});

async function withRun(request: APIRequestContext, body: (workflowId: string, runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-defaults-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    // The failure took every step's default to the hand-over.
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 })
      .toBe("handed-over");
    await body(workflowId, runId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rectOf(page: Page, selector: string): Promise<Rect | null> {
  return page.evaluate((query) => {
    const box = document.querySelector(query)?.getBoundingClientRect();
    return box && (box.width > 0 || box.height > 0) ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
  }, selector);
}

/** The rects of every card the path of an edge passes through, other than its own two. */
async function cardsUnder(page: Page, edgeId: string, from: string, to: string): Promise<string[]> {
  return page.evaluate(({ edge, ends }) => {
    const path = document.querySelector<SVGPathElement>(`.svelte-flow__edge[data-id="${edge}"] path.svelte-flow__edge-path`);
    if (!path) return ["no path"];
    const svg = path.ownerSVGElement;
    const matrix = path.getScreenCTM();
    if (!svg || !matrix) return ["no matrix"];
    const hits = new Set<string>();
    const length = path.getTotalLength();
    for (let at = 0; at <= length; at += 4) {
      const point = path.getPointAtLength(at).matrixTransform(matrix);
      for (const card of document.querySelectorAll<HTMLElement>(".svelte-flow__node")) {
        const id = card.dataset.id ?? "";
        if (ends.includes(id)) continue;
        const box = card.getBoundingClientRect();
        if (point.x > box.left && point.x < box.right && point.y > box.top && point.y < box.bottom) hits.add(id);
      }
    }
    return [...hits];
  }, { edge: edgeId, ends: [from, to] });
}

test("[TC-PDWEB-156] default branches are marked, listed and edited, and a run draws the one it took", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withRun(request, async (workflowId, runId) => {
    // The run's graph: the failure it took by the default, dotted and named, through no card.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "handed-over");
    const taken = page.locator('[data-testid="workflow-edge"][data-edge-id="default:bad:failure"]');
    await expect(taken).toHaveAttribute("data-inherited", "true");
    await expect(taken.getByTestId("workflow-edge-label")).toContainText("(default)");
    await expect(page.locator('[data-testid="workflow-edge"][data-inherited="true"]')).toHaveCount(1);
    expect(await cardsUnder(page, "default:bad:failure", "bad", "person")).toEqual([]);
    // The card opens on the main path: its column, the leftmost, is whole inside the card and starts at the top;
    // what does not fit is cut on the right.
    await page.waitForTimeout(800);
    const view = await page.evaluate(() => {
      const frame = document.querySelector('[data-testid="workflow-run-canvas"]')!.getBoundingClientRect();
      const cards = [...document.querySelectorAll('[data-testid="workflow-run-canvas"] .svelte-flow__node')].map((node) => node.getBoundingClientRect());
      const left = Math.min(...cards.map((card) => card.left));
      const column = cards.filter((card) => Math.abs(card.left - left) < 2);
      return { frame: { left: frame.left, top: frame.top, right: frame.right, bottom: frame.bottom }, column: column.map((card) => ({ left: card.left, top: card.top, right: card.right, bottom: card.bottom })), cards: cards.length };
    });
    expect(view.cards).toBeGreaterThan(2);
    for (const card of view.column) {
      expect(card.left, `a main-path card is cut at the left: ${JSON.stringify({ card, frame: view.frame })}`).toBeGreaterThanOrEqual(view.frame.left);
      expect(card.right, "a main-path card is cut at the right").toBeLessThanOrEqual(view.frame.right);
    }
    expect(Math.min(...view.column.map((card) => card.top)) - view.frame.top, "the graph does not start at the top of the card").toBeLessThan(64);
    await page.screenshot({ path: test.info().outputPath("defaults-run-1440.png"), fullPage: true });

    // The editor: no line for it, a mark on the card inside its title row, and the panel's list.
    await ready(page, `/workflows/${workflowId}`);
    await expect(page.locator('[data-testid="workflow-edge"][data-inherited="true"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="workflow-edge"][data-source="bad"][data-when="failure"]')).toHaveCount(0);
    const mark = page.locator('.svelte-flow__node[data-id="bad"] [data-testid="workflow-node-inherited"]');
    await expect(mark).toHaveAttribute("data-count", "1");
    const markBox = await rectOf(page, '.svelte-flow__node[data-id="bad"] [data-testid="workflow-node-inherited"]');
    const cardBox = await rectOf(page, '.svelte-flow__node[data-id="bad"] [data-testid="workflow-node"]');
    expect(markBox, "the mark has no box").not.toBeNull();
    expect(markBox!.right, "the mark runs past its card").toBeLessThanOrEqual(cardBox!.right + 0.5);
    expect(markBox!.width).toBeGreaterThan(8);
    await page.locator('.svelte-flow__node[data-id="bad"]').click();
    const row = page.locator('[data-testid="workflow-node-inherited-row"][data-when="failure"]');
    await expect(row).toHaveAttribute("data-target", "person");
    await expect(row).toHaveAttribute("data-scope", "any");
    await expect(row).toContainText("Ask a person");
    await page.screenshot({ path: test.info().outputPath("defaults-editor-1440.png"), fullPage: true });

    // The settings: the default is a row, and a phone's width keeps it inside its section.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await ready(page, `/workflows/${workflowId}`);
      await page.getByTestId("workflow-tab-settings").click();
      const section = page.getByTestId("workflow-settings-defaults");
      await section.scrollIntoViewIfNeeded();
      const settingsRow = section.getByTestId("workflow-default-row");
      await expect(settingsRow).toHaveCount(1);
      await expect(settingsRow).toHaveAttribute("data-branch", "failure");
      await expect(settingsRow.getByTestId("workflow-default-target")).toContainText("Ask a person");
      const rowBox = await rectOf(page, '[data-testid="workflow-default-row"]');
      const sectionBox = await rectOf(page, '[data-testid="workflow-settings-defaults"]');
      expect(rowBox!.right, "the row runs past its section").toBeLessThanOrEqual(sectionBox!.right + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: test.info().outputPath(`defaults-settings-${width}.png`), fullPage: true });
    }
  });
});
