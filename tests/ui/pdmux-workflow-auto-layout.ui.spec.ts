import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A workflow may leave its cards' positions out and arrange itself (`layout: "auto"`); the editor then
 * keeps the cards where the rule puts them, says so beside the zoom card, and offers no Tidy up. A
 * workflow with cards on top of each other says how many and offers one. An edge's menu marks it the main
 * path. Nothing runs, so no host is touched.
 */

const ID = (prefix: string): string => `${prefix}-${Date.now().toString(36)}`;
const node = (id: string, type: string, config: Record<string, unknown>, position?: { x: number; y: number }): Record<string, unknown> => ({ id, type, config, ...(position ? { position } : {}) });
const edge = (from: string, to: string, when = "success"): Record<string, unknown> => ({ id: `${from}-${to}-${when}`, from, to, when });

/** start, a test, a one-step side on `true` and a two-step way on `false`. */
function branching(name: string, extra: Record<string, unknown>, positions = false): Record<string, unknown> {
  const at = (x: number, y: number): { x: number; y: number } | undefined => (positions ? { x, y } : undefined);
  return {
    schema: "pdmux.workflow/v1",
    name,
    inputs: [],
    ...extra,
    nodes: [
      node("start", "trigger.manual", {}, at(0, 0)),
      node("c", "condition", { left: "{{ nodes.start.output }}", op: "exists" }, at(0, 128)),
      node("short", "delay", { ms: 1_000 }, at(0, 256)),
      node("long1", "delay", { ms: 1_000 }, at(288, 256)),
      node("long2", "delay", { ms: 1_000 }, at(288, 384)),
    ],
    edges: [edge("start", "c"), edge("c", "short", "true"), edge("c", "long1", "false"), edge("long1", "long2")],
  };
}

async function withWorkflow(request: APIRequestContext, definition: Record<string, unknown>, run: (id: string) => Promise<void>): Promise<void> {
  const created = await request.post("/api/workflows", { data: { definition } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await run(id);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
}

const card = (page: Page, id: string) => page.locator(`[data-testid="workflow-node"][data-node-id="${id}"]`);

async function left(page: Page, id: string): Promise<number> {
  const box = await card(page, id).boundingBox();
  expect(box, `${id} is not drawn`).not.toBeNull();
  return Math.round(box!.x);
}

async function open(page: Page, id: string, cards: number): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page, `/workflows/${id}`);
  await expect(page.getByTestId("workflow-node")).toHaveCount(cards);
  await page.waitForTimeout(400);
}

test("[TC-PDFLOW-285] a workflow that arranges itself keeps its cards, says so and offers no tidy-up; the setting turns it on and off", async ({ page, request }) => {
  await withWorkflow(request, branching(ID("auto"), { layout: "auto" }), async (id) => {
    await open(page, id, 5);
    await page.screenshot({ path: test.info().outputPath("auto-1440.png") });
    await expect(page.getByTestId("workflow-arranged-note")).toBeVisible();
    await expect(page.getByTestId("workflow-tidy")).toHaveCount(0);
    await expect(page.getByTestId("workflow-crowded-note")).toHaveCount(0);
    // The main column is the longer way: the cards of `false` stand under the test, the short side is beside.
    expect(await left(page, "long1")).toBe(await left(page, "c"));
    expect(await left(page, "short")).toBeGreaterThan(await left(page, "c"));

    // A card cannot be dragged.
    // (A drag on a card that cannot move pans the canvas, so the card is measured against another card.)
    const offset = async (): Promise<{ x: number; y: number }> => {
      const [a, b] = [(await card(page, "short").boundingBox())!, (await card(page, "c").boundingBox())!];
      return { x: Math.round(a.x - b.x), y: Math.round(a.y - b.y) };
    };
    const was = await offset();
    const before = (await card(page, "short").boundingBox())!;
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    await page.mouse.move(before.x + before.width / 2 + 120, before.y + before.height / 2 + 90, { steps: 8 });
    await page.mouse.up();
    expect(await offset()).toEqual(was);

    // The setting: off keeps the cards, offers Tidy up and lets a card move; on arranges again at once.
    await page.getByTestId("workflow-tab-settings").click();
    const toggle = page.getByTestId("workflow-settings-layout-auto");
    await expect(toggle).toBeChecked();
    await toggle.click();
    await page.getByTestId("workflow-tab-editor").click();
    await expect(page.getByTestId("workflow-arranged-note")).toHaveCount(0);
    await expect(page.getByTestId("workflow-tidy")).toBeVisible();
    expect(await offset()).toEqual(was);
    const moved = (await card(page, "short").boundingBox())!;
    await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
    await page.mouse.down();
    await page.mouse.move(moved.x + moved.width / 2 + 120, moved.y + moved.height / 2 + 90, { steps: 8 });
    await page.mouse.up();
    expect(Math.round((await card(page, "short").boundingBox())!.x)).toBeGreaterThan(Math.round(moved.x) + 60);
    await page.getByTestId("workflow-tab-settings").click();
    await toggle.click();
    await page.getByTestId("workflow-tab-editor").click();
    await expect(page.getByTestId("workflow-arranged-note")).toBeVisible();
    await page.waitForTimeout(300);
    expect(await left(page, "short")).toBeGreaterThan(await left(page, "c"));
    expect(await left(page, "long1")).toBe(await left(page, "c"));
  });
});

test("[TC-PDFLOW-287] cards on top of each other are counted beside the zoom card, and its Tidy up action separates them", async ({ page, request }) => {
  const piled = branching(ID("piled"), {}, true);
  for (const item of piled.nodes as Array<{ position: { x: number; y: number } }>) item.position = { x: 40, y: 20 };
  await withWorkflow(request, piled, async (id) => {
    await open(page, id, 5);
    const note = page.getByTestId("workflow-crowded-note");
    await expect(note).toBeVisible();
    await expect(note).toHaveAttribute("data-count", "5");
    await expect(page.getByTestId("workflow-arranged-note")).toHaveCount(0);
    // Quiet: an outline button, not the page's filled one, and inside the canvas next to the zoom card.
    const action = page.getByTestId("workflow-crowded-tidy");
    await expect(action).toBeVisible();
    // The note is the zoom card's caption: inside its surface, above the buttons.
    const noteBox = (await note.boundingBox())!;
    const zoomBox = (await page.getByTestId("workflow-canvas-zoom").boundingBox())!;
    expect(noteBox.x).toBeGreaterThanOrEqual(zoomBox.x);
    expect(noteBox.x + noteBox.width).toBeLessThanOrEqual(zoomBox.x + zoomBox.width + 1);
    expect(noteBox.y).toBeGreaterThanOrEqual(zoomBox.y);
    expect(noteBox.y + noteBox.height).toBeLessThanOrEqual((await page.getByTestId("workflow-fit").boundingBox())!.y + 1);
    await page.screenshot({ path: test.info().outputPath("crowded-1440.png") });
    await action.click();
    await expect(note).toHaveCount(0);
    await page.waitForTimeout(400);
    expect(await left(page, "long1")).toBe(await left(page, "c"));
    await page.screenshot({ path: test.info().outputPath("crowded-tidied-1440.png") });
  });
});

/** The contrast ratio of the note's text against the zoom card's surface, read from what is drawn. */
async function noteContrast(page: Page, testId: string): Promise<number> {
  return page.evaluate((id) => {
    const rgb = (css: string): [number, number, number] => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!];
    };
    const light = ([r, g, b]: [number, number, number]): number => {
      const lin = (v: number): number => ((v / 255) <= 0.03928 ? v / 255 / 12.92 : (((v / 255) + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const note = document.querySelector(`[data-testid="${id}"]`)!;
    const card = document.querySelector('[data-testid="workflow-canvas-zoom"]')!;
    const a = light(rgb(getComputedStyle(note).color));
    const b = light(rgb(getComputedStyle(card).backgroundColor));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, testId);
}

test("[TC-PDWEB-234] the quiet notes are the zoom card's caption and read at 4.5 to 1 in light and dark", async ({ page, request }) => {
  const piled = branching(ID("caption"), {}, true);
  for (const item of piled.nodes as Array<{ position: { x: number; y: number } }>) item.position = { x: 40, y: 20 };
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await withWorkflow(request, branching(ID("caption-auto"), { layout: "auto" }), async (id) => {
      await open(page, id, 5);
      expect(await noteContrast(page, "workflow-arranged-note"), `${scheme}: the arranged note`).toBeGreaterThanOrEqual(4.5);
      const zoom = (await page.getByTestId("workflow-canvas-zoom").boundingBox())!;
      const note = (await page.getByTestId("workflow-arranged-note").boundingBox())!;
      expect(note.y).toBeGreaterThanOrEqual(zoom.y);
      expect(note.y + note.height).toBeLessThanOrEqual(zoom.y + zoom.height);
    });
    await withWorkflow(request, piled, async (id) => {
      await open(page, id, 5);
      expect(await noteContrast(page, "workflow-crowded-note"), `${scheme}: the crowded note`).toBeGreaterThanOrEqual(4.5);
    });
  }
});

test("[TC-PDFLOW-295] on a phone the crowded note goes with the zoom card when a node's panel is open", async ({ page, request }) => {
  const piled = branching(ID("phone"), {}, true);
  for (const item of piled.nodes as Array<{ position: { x: number; y: number } }>) item.position = { x: 40, y: 20 };
  await withWorkflow(request, piled, async (id) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(5);
    await page.waitForTimeout(400);
    await expect(page.getByTestId("workflow-canvas-zoom")).toBeVisible();
    await expect(page.getByTestId("workflow-crowded-note")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("crowded-390.png") });
    await card(page, "c").click({ force: true });
    await expect(page.getByTestId("workflow-canvas-zoom")).toHaveCount(0);
    await expect(page.getByTestId("workflow-crowded-note")).toHaveCount(0);
    await expect(page.getByTestId("workflow-crowded-tidy")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("crowded-panel-390.png") });
  });
});

/** How many edge lines pass through each "+" (inside, 3px in from its edge). A "+" belongs on one line only. */
async function linesThroughPluses(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const paths = [...document.querySelectorAll<SVGPathElement>('path[class*="edge-path"]')].filter((path) => path.getTotalLength() > 0);
    const sampled = paths.map((path) => {
      const matrix = path.getScreenCTM()!;
      const length = path.getTotalLength();
      const points: Array<{ x: number; y: number }> = [];
      for (let at = 0; at <= length; at += 2) {
        const point = path.getPointAtLength(at);
        points.push({ x: point.x * matrix.a + matrix.e, y: point.y * matrix.d + matrix.f });
      }
      return points;
    });
    return [...document.querySelectorAll('[data-testid="workflow-edge-insert"]')].map((button) => {
      const box = button.getBoundingClientRect();
      return sampled.filter((points) => points.some((point) => point.x > box.left + 3 && point.x < box.right - 3 && point.y > box.top + 3 && point.y < box.bottom - 3)).length;
    });
  });
}

test("[TC-PDFLOW-283] a branch's plus lies on its own line only, at 1440 and at 390", async ({ page, request }) => {
  const ask = (name: string): Record<string, unknown> => ({
    schema: "pdmux.workflow/v1", name, inputs: [], layout: "auto",
    nodes: [
      node("start", "trigger.manual", {}),
      node("ask", "approval", { title: "Which?", options: [{ id: "a1", label: "A" }, { id: "a2", label: "B" }, { id: "a3", label: "C" }] }),
      node("x1", "notify", { title: "1" }), node("x2", "notify", { title: "2" }), node("x3", "notify", { title: "3" }),
    ],
    edges: [edge("start", "ask"), edge("ask", "x1", "a1"), edge("ask", "x2", "a2"), edge("ask", "x3", "a3")],
  });
  for (const [definition, cards] of [[branching(ID("fork2"), { layout: "auto" }), 5], [ask(ID("fork3")), 5]] as const) {
    await withWorkflow(request, definition, async (id) => {
      for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(size);
        await ready(page, `/workflows/${id}`);
        await expect(page.getByTestId("workflow-node")).toHaveCount(cards);
        await page.waitForTimeout(600);
        await page.screenshot({ path: test.info().outputPath(`fork-${String(definition.name)}-${size.width}.png`) });
        const counts = await linesThroughPluses(page);
        expect(counts.length).toBeGreaterThan(2);
        expect(counts.filter((count) => count > 1), `${size.width}px: a plus lies on more than one line`).toEqual([]);
      }
    });
  }
});

test("[TC-PDFLOW-288] an edge's menu marks it the main path, one per node, and the tidy-up stands it in the main column", async ({ page, request }) => {
  await withWorkflow(request, branching(ID("main"), {}, true), async (id) => {
    await open(page, id, 5);
    await page.getByTestId("workflow-tidy").click();
    await page.waitForTimeout(400);
    // The longer side is the main column.
    expect(await left(page, "long1")).toBe(await left(page, "c"));
    expect(await left(page, "short")).toBeGreaterThan(await left(page, "c"));

    const trueEdge = page.locator('[data-testid="workflow-edge"][data-source="c"][data-when="true"]');
    await trueEdge.getByTestId("workflow-edge-condition").click();
    const mark = page.getByTestId("workflow-edge-main");
    await expect(mark).toBeVisible();
    await expect(mark).not.toBeChecked();
    await mark.click();
    await page.getByTestId("workflow-tidy").click();
    await page.waitForTimeout(400);
    expect(await left(page, "short")).toBe(await left(page, "c"));
    expect(await left(page, "long1")).toBeGreaterThan(await left(page, "c"));
    await page.screenshot({ path: test.info().outputPath("main-1440.png") });

    // Marking the other side takes the mark off this one.
    await page.locator('[data-testid="workflow-edge"][data-source="c"][data-when="false"]').getByTestId("workflow-edge-condition").click();
    await page.getByTestId("workflow-edge-main").click();
    await page.locator('[data-testid="workflow-edge"][data-source="c"][data-when="true"]').getByTestId("workflow-edge-condition").click();
    await expect(page.getByTestId("workflow-edge-main")).not.toBeChecked();
    await page.keyboard.press("Escape");

    // Saved, the mark is in the stored definition, on one edge only.
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
    const stored = (await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { definition: { edges: Array<{ id: string; main?: boolean }> } } };
    expect(stored.workflow.definition.edges.filter((item) => item.main === true).map((item) => item.id)).toEqual(["c-long1-false"]);
  });
});

test("[TC-PDFLOW-289] a failure edge's menu has no main path item", async ({ page, request }) => {
  const definition = branching(ID("failure"), {}, true);
  (definition.edges as Array<Record<string, unknown>>).push(edge("long2", "short", "failure"));
  await withWorkflow(request, definition, async (id) => {
    await open(page, id, 5);
    await page.locator('[data-testid="workflow-edge"][data-source="long2"][data-when="failure"]').getByTestId("workflow-edge-condition").click();
    await expect(page.getByTestId("workflow-edge-delete")).toBeVisible();
    await expect(page.getByTestId("workflow-edge-main")).toHaveCount(0);
  });
});
