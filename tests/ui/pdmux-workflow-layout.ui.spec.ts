import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";

/**
 * The workflow editor gives its room to the graph (2026-12 redesign): one 48px header row
 * holds back, title, state, the tabs, the notices and the actions, and the graph's own
 * tools float inside it. Four stacked rows once started the canvas at 137px on a desktop
 * and 217px on a phone, and left it 81% and 58% of the page.
 *
 * "The page" is the route's own region (`data-pdmux-region="page"`): what the shell leaves
 * for it, so the shell's rail, list column and bottom tabs are not counted against it.
 *
 * Nothing runs, so no host is touched and the server's workflow switch does not matter.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** A main path of ten steps with a branch to the right, laid out the way tidy-up lays it out. */
function tall(name: string): Record<string, unknown> {
  const main = ["start", "a", "b", "ask", "c", "d", "e", "f", "g", "end"];
  const nodes = main.map((id, index) => ({
    id,
    type: index === 0 ? "trigger.manual" : id === "ask" ? "approval" : "delay",
    config: index === 0 ? {} : id === "ask" ? { title: "Go on?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } : { ms: 1_000 },
    position: { x: 0, y: index * 96 },
  }));
  nodes.push({ id: "side", type: "delay", config: { ms: 1_000 }, position: { x: 300, y: 4 * 96 } });
  const edges = main.slice(1).map((id, index) => ({ id: `e${index + 1}`, from: main[index]!, to: id, when: main[index] === "ask" ? "go" : "success" }));
  edges.push({ id: "eside", from: "ask", to: "side", when: "stop" });
  return { schema: "pdmux.workflow/v1", name, inputs: [], nodes, edges };
}

async function withTallWorkflow(request: APIRequestContext, run: (id: string) => Promise<void>): Promise<void> {
  const created = await request.post("/api/workflows", { data: { definition: tall(`layout-${Date.now().toString(36)}`) } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await run(id);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
}

async function rects(page: Page, ids: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((selectors) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(selectors)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, ids);
}

const EDITOR = {
  page: '[data-testid="workflow-editor-page"]',
  header: '[data-testid="workflow-editor-header"]',
  canvas: '[data-testid="workflow-canvas"]',
  tools: '[data-testid="workflow-canvas-tools"]',
  zoom: '[data-testid="workflow-canvas-zoom"]',
};

/** Share of the page's area the canvas covers, in percent. */
const share = (canvas: Rect, page: Rect): number => (canvas.width * canvas.height * 100) / (page.width * page.height);

/** The editor's measured geometry once the first view has settled. */
async function opened(page: Page, id: string, shot: string): Promise<Record<string, Rect | null>> {
  await ready(page, `/workflows/${id}`);
  await expect(page.getByTestId("workflow-node")).toHaveCount(11);
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath(shot) });
  return rects(page, EDITOR);
}

test("[TC-PDFLOW-043] the editor's header is one 48px row and the graph starts right under it, its tools floating inside", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    const box = await opened(page, id, "editor-1440.png");
    expect(Math.round(box.header!.height), "the header is not one 48px row").toBe(48);
    expect(Math.round(box.canvas!.top - box.page!.top), "the canvas does not start under the header").toBe(48);
    // The tabs and the actions are in that one row.
    for (const testId of ["workflow-tab-editor", "workflow-tab-settings", "workflow-save", "workflow-more"]) {
      const control = (await page.getByTestId(testId).boundingBox())!;
      expect(control.y + control.height, `${testId} is not in the header`).toBeLessThanOrEqual(box.header!.bottom + 0.5);
    }
    // Add node and tidy up float at the canvas's top-left, zoom and fit at its bottom-left.
    for (const [key, card] of [["tools", box.tools!], ["zoom", box.zoom!]] as const) {
      expect(card.left, `${key} is not inside the canvas`).toBeGreaterThanOrEqual(box.canvas!.left);
      expect(card.top).toBeGreaterThanOrEqual(box.canvas!.top);
      expect(card.bottom).toBeLessThanOrEqual(box.canvas!.bottom);
    }
    expect(box.tools!.top - box.canvas!.top).toBeLessThan(24);
    expect(box.canvas!.bottom - box.zoom!.bottom).toBeLessThan(24);
    await expect(page.getByTestId("workflow-canvas-tools").getByTestId("workflow-add-node")).toBeVisible();
    await expect(page.getByTestId("workflow-canvas-zoom").getByTestId("workflow-fit")).toBeVisible();
    // The first card opens clear of the tool card, not under it.
    const first = (await page.locator('[data-testid="workflow-node"][data-node-id="start"]').boundingBox())!;
    const overlaps = first.x < box.tools!.right && first.x + first.width > box.tools!.left && first.y < box.tools!.bottom && first.y + first.height > box.tools!.top;
    expect(overlaps, "the tool card covers the first card").toBe(false);
  });
});

test("[TC-PDFLOW-044] the canvas covers at least 88% of the page on a desktop", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    const box = await opened(page, id, "editor-share-1440.png");
    expect(share(box.canvas!, box.page!), "the canvas is under 88% of the page").toBeGreaterThanOrEqual(88);
  });
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDFLOW-043] the phone's header is one 44px row over a tab row, and the graph starts by 80px", async ({ page, request }) => {
    await withTallWorkflow(request, async (id) => {
      const box = await opened(page, id, "editor-390.png");
      expect(box.canvas!.top - box.page!.top, "the canvas starts below 80px").toBeLessThanOrEqual(80);
      // The cards' buttons are a finger's size.
      for (const testId of ["workflow-add-node", "workflow-tidy", "workflow-zoom-in", "workflow-fit", "workflow-back", "workflow-more"]) {
        const control = (await page.getByTestId(testId).boundingBox())!;
        expect(control.height, `${testId} is under 44px`).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    });
  });

  test("[TC-PDFLOW-044] the canvas covers at least 80% of the page on a phone", async ({ page, request }) => {
    await withTallWorkflow(request, async (id) => {
      const box = await opened(page, id, "editor-share-390.png");
      expect(share(box.canvas!, box.page!), "the canvas is under 80% of the page").toBeGreaterThanOrEqual(80);
    });
  });
});
