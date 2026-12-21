import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The workflow editor gives its room to the graph (2026-12 redesign): one 48px header row
 * holds back, title, state, the tabs, the notices and the actions, and the graph's own
 * tools float inside it. Four stacked rows once started the canvas at 137px on a desktop
 * and 217px on a phone, and left it 81% and 58% of the page.
 *
 * "The page" is the route's own region (`data-pdmux-region="page"`): what the shell leaves
 * for it, less the workflow list column when that is open, so the shell's rail, the list and
 * the bottom tabs are not counted against it. Beside the node panel the contract asks 60% with
 * the list open and 65% with it folded: the same 400px panel is more of a narrower page.
 *
 * Nothing runs, so no host is touched and the server's workflow switch does not matter.
 */

type Rect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

/** A main path of ten steps with a branch to the right, laid out the way tidy-up lays it out. */
function tall(name: string): Record<string, unknown> {
  const main = ["start", "a", "b", "ask", "c", "d", "e", "f", "g", "end"];
  const nodes = main.map((id, index) => ({
    id,
    type: index === 0 ? "trigger.manual" : id === "ask" ? "approval" : "delay",
    config:
      index === 0
        ? {}
        : id === "ask"
          ? {
              title: "Go on?",
              options: [
                { id: "go", label: "Go" },
                { id: "stop", label: "Stop" },
              ],
            }
          : { ms: 1_000 },
    position: { x: 0, y: index * 96 },
  }));
  // Far enough right that the docked panel covers it until the view pans.
  nodes.push({
    id: "side",
    type: "delay",
    config: { ms: 1_000 },
    position: { x: 900, y: 4 * 96 },
  });
  const edges = main.slice(1).map((id, index) => ({
    id: `e${index + 1}`,
    from: main[index]!,
    to: id,
    when: main[index] === "ask" ? "go" : "success",
  }));
  edges.push({ id: "eside", from: "ask", to: "side", when: "stop" });
  return { schema: "pdmux.workflow/v1", name, inputs: [], nodes, edges };
}

async function withTallWorkflow(request: APIRequestContext, run: (id: string) => Promise<void>): Promise<void> {
  const created = await request.post("/api/workflows", {
    data: { definition: tall(`layout-${Date.now().toString(36)}`) },
  });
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
      // Not drawn (display: none) reads as absent, not as a box at 0,0.
      out[key] = box && (box.width > 0 || box.height > 0)
        ? {
            left: box.left,
            top: box.top,
            right: box.right,
            bottom: box.bottom,
            width: box.width,
            height: box.height,
          }
        : null;
    }
    return out;
  }, ids);
}

const EDITOR = {
  page: '[data-testid="workflow-editor-page"]',
  list: '[data-testid="workflow-list-column"]',
  header: '[data-testid="workflow-editor-header"]',
  canvas: '[data-testid="workflow-canvas"]',
  tools: '[data-testid="workflow-canvas-tools"]',
  zoom: '[data-testid="workflow-canvas-zoom"]',
};

/** Share of the page's area the canvas covers, in percent. */
const share = (canvas: Rect, page: Rect): number => (canvas.width * canvas.height * 100) / (page.width * page.height);

/**
 * Opens or folds the workflow list column from the editor's header and returns how it was,
 * to put back: the choice is saved on the account, shared with the terminal page's list.
 */
async function setList(page: Page, open: boolean): Promise<boolean> {
  const toggle = page.getByTestId("workflow-list-toggle");
  const was = (await toggle.getAttribute("aria-pressed")) === "true";
  // The choice is saved after a debounce; a page loaded before that save reads the old one,
  // so wait for the write rather than a fixed time.
  if (was !== open) {
    const saved = page.waitForResponse((response) => response.url().includes("/api/prefs/layouts/") && response.request().method() === "PUT");
    await toggle.click();
    await saved;
  }
  await expect(toggle).toHaveAttribute("aria-pressed", String(open));
  await expect(page.getByTestId("workflow-list-column")).toBeVisible({
    visible: open,
  });
  await page.waitForTimeout(400);
  return was;
}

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
    for (const [key, card] of [
      ["tools", box.tools!],
      ["zoom", box.zoom!],
    ] as const) {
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

test("[TC-PDFLOW-044] the canvas covers at least 88% of the page on a desktop with the list folded, and the list folds from the header", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    await opened(page, id, "editor-share-1440.png");
    // The list's own button sits at the header's far left.
    const header = await rects(page, {
      header: EDITOR.header,
      toggle: '[data-testid="workflow-list-toggle"]',
      back: '[data-testid="workflow-back"]',
    });
    expect(header.toggle!.left - header.header!.left).toBeLessThan(12);
    expect(header.toggle!.right).toBeLessThanOrEqual(header.back!.left);
    const was = await setList(page, false);
    try {
      const folded = await rects(page, EDITOR);
      await page.screenshot({
        path: test.info().outputPath("editor-share-1440-folded.png"),
      });
      expect(folded.list).toBeNull();
      expect(share(folded.canvas!, folded.page!), "the canvas is under 88% of the page").toBeGreaterThanOrEqual(88);
      await setList(page, true);
      const open = await rects(page, EDITOR);
      expect(Math.round(open.list!.width)).toBe(232);
      test.info().annotations.push({
        type: "share",
        description: `folded ${share(folded.canvas!, folded.page!).toFixed(1)}%, list open ${share(open.canvas!, open.page!).toFixed(1)}%`,
      });
    } finally {
      await setList(page, was);
    }
  });
});

/** Opens the panel on node `id` and waits for the canvas to have narrowed and panned. */
async function openPanel(page: Page, id: string): Promise<void> {
  await page.locator(`[data-testid="workflow-node"][data-node-id="${id}"]`).click();
  await expect(page.getByTestId("workflow-node-panel")).toHaveAttribute("data-node-id", id);
  await page.waitForTimeout(500);
}

/** Whether the centre of node `id` is on screen inside the canvas and nothing covers it. */
async function nodeInView(page: Page, id: string): Promise<{ inside: boolean; hit: boolean }> {
  return page.evaluate((nodeId) => {
    const card = document.querySelector(`[data-testid="workflow-node"][data-node-id="${nodeId}"]`)!.getBoundingClientRect();
    const canvas = document.querySelector('[data-testid="workflow-canvas"]')!.getBoundingClientRect();
    const x = card.left + card.width / 2;
    const y = card.top + card.height / 2;
    const inside = card.left >= canvas.left && card.right <= canvas.right && card.top >= canvas.top && card.bottom <= canvas.bottom;
    const hit = document.elementFromPoint(x, y)?.closest(`[data-testid="workflow-node"]`)?.getAttribute("data-node-id") === nodeId;
    return { inside, hit };
  }, id);
}

/**
 * Text in the panel's body that reaches past its content box (the 16px padding), as
 * "<text> right=<x> > <limit>". Each text node is measured by its own range, so a long
 * token that a paragraph's box does not show is still caught.
 */
async function textPastPadding(page: Page): Promise<string[]> {
  return page.getByTestId("workflow-node-panel-body").evaluate((body) => {
    const box = body.getBoundingClientRect();
    const style = getComputedStyle(body);
    const limit = box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth) + 0.5;
    const out: string[] = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      // A range reports the full width even for a clipped screen reader description.
      if (!text.textContent?.trim() || text.parentElement?.closest(".sr-only")) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && rect.right > limit) out.push(`${text.textContent.trim().slice(0, 40)} right=${Math.round(rect.right)} > ${Math.round(limit)}`);
      }
    }
    return out;
  });
}

/** Opens the approval's panel and returns how often the template variables are spelled out in it. */
async function variableSentences(page: Page): Promise<number> {
  return page.getByTestId("workflow-node-panel-body").evaluate((body) => (body.textContent?.match(/inputs\.name/g) ?? []).length);
}

const overlap = (a: Rect, b: Rect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

test("[TC-PDFLOW-045] the node panel docks at the right, 400px, beside a canvas that keeps 60% of the page and the chosen card in view", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(11);
    // The last card of the main path is below the first view; the side branch is right of it.
    const was = await setList(page, true);
    try {
      for (const listOpen of [true, false]) {
        // Each state from a fresh first view. (Folding is saved after a pause, so a reload right
        // after the click could still find it open: fold after the load.)
        await ready(page, `/workflows/${id}`);
        await expect(page.getByTestId("workflow-node")).toHaveCount(11);
        await setList(page, listOpen);
        await page.getByTestId("workflow-fit").click();
        for (const target of ["end", "side"]) {
          await openPanel(page, target);
          await page.screenshot({
            path: test.info().outputPath(`panel-${target}-1440-${listOpen ? "list" : "folded"}.png`),
          });
          const box = await rects(page, {
            ...EDITOR,
            panel: '[data-testid="workflow-node-panel"]',
          });
          expect(Math.round(box.panel!.width), "the panel is not 400px").toBe(400);
          expect(Math.round(box.panel!.right)).toBe(Math.round(box.page!.right));
          expect(Math.round(box.panel!.top), "the panel does not start under the header").toBe(Math.round(box.canvas!.top));
          // Docked, not laid over: the canvas narrows to end where the panel starts.
          expect(Math.abs(box.canvas!.right - box.panel!.left), "the canvas runs under the panel").toBeLessThanOrEqual(1);
          // 60% with the workflow list open, 65% with it folded (design contract §7-1).
              const ratio = share(box.canvas!, box.page!);
          test.info().annotations.push({
            type: "share",
            description: `panel on ${target}, list ${listOpen ? "open" : "folded"}: ${ratio.toFixed(1)}%`,
          });
          expect(ratio, "the canvas is too small beside the panel").toBeGreaterThanOrEqual(listOpen ? 60 : 65);
          for (const card of [box.tools!, box.zoom!]) expect(overlap(card, box.panel!), "a canvas card is under the panel").toBe(false);
          expect(await nodeInView(page, target), `${target} is not in view beside the panel`).toEqual({ inside: true, hit: true });
        }
      }
      // Not a dialog: nothing darkens or blurs the graph, and it still answers clicks.
      await expect(page.locator('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]')).toHaveCount(0);
      const filter = await page.getByTestId("workflow-canvas").evaluate((element) => getComputedStyle(element.closest("[data-pdmux-region]")!).backdropFilter);
      expect(filter === "none" || filter === "").toBe(true);
      await expect(page.getByTestId("workflow-save")).not.toHaveClass(/bg-primary(?!\/)/);
    } finally {
      await setList(page, was);
    }
  });
});

test("[TC-PDFLOW-046] cancel and Escape put the node back as it was, apply keeps it, and another card applies and moves the panel", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(11);
    const name = page.getByTestId("workflow-node-name");
    const card = (nodeId: string) => page.locator(`[data-testid="workflow-node"][data-node-id="${nodeId}"]`);

    // Idle, Save wears one disabled look, panel open or not; filled only with something to save.
    const save = page.getByTestId("workflow-save");
    const filled = async (): Promise<boolean> => (await save.getAttribute("class"))!.split(/\s+/).includes("bg-primary");
    expect(await filled(), "an idle Save is filled").toBe(false);
    await expect(save).toBeDisabled();

    // Focus goes to the panel's heading, so a phone keyboard does not jump up.
    await openPanel(page, "a");
    await expect(page.getByTestId("workflow-node-panel-title")).toBeFocused();

    // Cancel: what was typed is gone, from the graph too.
    await name.fill("Typed then cancelled");
    await expect(card("a")).toContainText("Typed then cancelled");
    await page.getByTestId("workflow-node-panel-cancel").click();
    await expect(page.getByTestId("workflow-node-panel")).toHaveCount(0);
    await expect(card("a")).not.toContainText("Typed then cancelled");
    await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
    // Focus returns to the card the panel was about.
    await expect(page.locator('.svelte-flow__node[data-id="a"]')).toBeFocused();

    // Escape, from inside a field, is Cancel.
    await openPanel(page, "a");
    await name.fill("Typed then escaped");
    await name.press("Escape");
    await expect(page.getByTestId("workflow-node-panel")).toHaveCount(0);
    await expect(card("a")).not.toContainText("Typed then escaped");

    // Apply keeps it, and the draft is unsaved.
    await openPanel(page, "a");
    await name.fill("Kept by apply");
    await page.getByTestId("workflow-node-panel-apply").click();
    await expect(page.getByTestId("workflow-node-panel")).toHaveCount(0);
    await expect(card("a")).toContainText("Kept by apply");
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    expect(await filled(), "Save with something to save is not filled").toBe(true);

    // Another card while the panel is open: the first change is kept, the panel moves, and
    // Cancel there takes back only what was typed there.
    await openPanel(page, "b");
    await name.fill("Kept by switching");
    await openPanel(page, "c");
    await expect(card("b")).toContainText("Kept by switching");
    await name.fill("Cancelled on c");
    await page.getByTestId("workflow-node-panel-cancel").click();
    await expect(card("c")).not.toContainText("Cancelled on c");
    await expect(card("b")).toContainText("Kept by switching");
    await expect(card("a")).toContainText("Kept by apply");

    // A change on the graph while the panel is open is not the panel's to take back.
    await openPanel(page, "d");
    await page.getByTestId("workflow-tidy").click();
    await name.fill("Then cancelled");
    await page.getByTestId("workflow-node-panel-cancel").click();
    await expect(card("d")).not.toContainText("Then cancelled");
    await expect(card("a")).toContainText("Kept by apply");
  });
});

test("[TC-PDFLOW-048] the node panel's text stays inside its padding, and the template variables are explained once, behind an info button", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(11);
    await openPanel(page, "ask");
    await page.screenshot({
      path: test.info().outputPath("panel-ask-1440.png"),
    });
    expect(await textPastPadding(page), "text reaches into the panel's padding").toEqual([]);
    // Not a sentence under every template field: one info button beside the first one's label.
    expect(await variableSentences(page), "the variables are spelled out in the panel body").toBe(0);
    const body = page.getByTestId("workflow-node-panel-body");
    // The values, the time limit and the facts of an approval: no more than three explanations in one form.
    await expect(body.getByTestId("info-hint")).toHaveCount(3);
    const info = body.getByRole("button", { name: "Help: Values you can use" });
    await expect(info).toHaveCount(1);
    await info.click();
    await expect(page.getByTestId("info-hint-content")).toContainText("inputs.name");
  });
});

test("[TC-PDFLOW-050] the workflow list is a page header over one search field and a table at the page's width", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now().toString(36);
  const names = [`list-alpha-${stamp}`, `list-beta-${stamp}`];
  const ids: string[] = [];
  try {
    for (const name of names) {
      const created = await request.post("/api/workflows", { data: { definition: { ...tall(name) } } });
      expect(created.ok(), await created.text()).toBe(true);
      ids.push(((await created.json()) as { id: string }).id);
    }
    await ready(page, "/workflows");
    await page.screenshot({ path: test.info().outputPath("list-1440.png") });
    const box = await rects(page, {
      page: '[data-testid="workflows-page"]',
      header: '[data-slot="page-header"]',
      tabs: '[data-testid="workflows-tab-list"]',
      search: '[data-testid="workflows-search"]',
      table: '[data-testid="workflows-table"]',
    });
    // The title and its tabs are the page's head, the search and the table right under them.
    expect(box.header!.top - box.page!.top).toBeLessThanOrEqual(16);
    expect(box.search!.top - box.tabs!.bottom).toBeLessThanOrEqual(80);
    // The table uses the page's width (it stopped at 1152px, leaving a gutter on a wide screen).
    expect(box.page!.right - box.table!.right, "the table stops short of the page's edge").toBeLessThanOrEqual(25);
    expect(box.table!.left - box.page!.left).toBeLessThanOrEqual(25);
    // Not a filled badge: the count of runs in flight only counts (ui-changes.md).
    const count = page.getByTestId("workflows-active-count");
    if (await count.count()) expect((await count.getAttribute("class"))!.split(/\s+/)).not.toContain("bg-primary");

    // One field finds by name.
    const rows = page.getByTestId("workflow-row-name");
    await page.getByTestId("workflows-search").fill(`alpha-${stamp}`);
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveText(names[0]!);
    await page.getByTestId("workflows-search").fill(`no-such-${stamp}`);
    await expect(rows).toHaveCount(0);
    await expect(page.getByTestId("workflows-table")).toContainText("No workflow matches.");
  } finally {
    for (const id of ids) await request.delete(`/api/workflows/${id}`);
  }
});

test("[TC-PDFLOW-052] the workflow list column says it is loading, could not load (with a retry), or has no workflows: never a heading over nothing", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withTallWorkflow(request, async (id) => {
    const column = page.getByTestId("workflow-list-column");
    const state = column.getByTestId("workflow-list-column-state");
    // The column's own read of the list; the page's data is the server's and is not touched.
    let answer: "hold" | "fail" | "empty" | "real" = "hold";
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/api\/workflows$/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (answer === "hold") {
        await held;
        return route.fulfill({ json: { workflows: [] } }).catch(() => {});
      }
      if (answer === "fail") return route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL", message: "boom", statusCode: 500 } } });
      if (answer === "empty") return route.fulfill({ json: { workflows: [] } });
      return route.fallback();
    });
    const was = await (async () => {
      await ready(page, `/workflows/${id}`);
      return setList(page, true);
    })();
    try {
      // Loading: one muted line, not an empty column.
      await expect(state).toHaveAttribute("data-state", "loading");
      await expect(state).toHaveText("Loading workflows…");
      release();

      // Could not load: says so, and offers to try again.
      answer = "fail";
      await ready(page, `/workflows/${id}`);
      await expect(state).toHaveAttribute("data-state", "failed");
      await expect(state).toContainText("Could not load the list.");
      await page.screenshot({ path: test.info().outputPath("column-failed.png") });
      answer = "real";
      await state.getByRole("button", { name: "Try again" }).click();
      await expect(state).toHaveCount(0);
      await expect(column.locator(`[data-pdmux-workflow="${id}"]`)).toBeVisible();

      // No workflows: says so.
      answer = "empty";
      await ready(page, `/workflows/${id}`);
      await expect(state).toHaveAttribute("data-state", "empty");
      await expect(state).toHaveText("No workflows yet.");
    } finally {
      release();
      await page.unroute(/\/api\/workflows$/);
      await setList(page, was);
    }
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

  test("[TC-PDFLOW-047] on a phone the node panel docks under the graph, which keeps the chosen card in view above it", async ({ page, request }) => {
    await withTallWorkflow(request, async (id) => {
      await ready(page, `/workflows/${id}`);
      await expect(page.getByTestId("workflow-node")).toHaveCount(11);
      // "e" starts in view low on the screen; the panel takes that part, and the card must stay in view above it.
      for (const target of ["e"]) {
        await openPanel(page, target);
        await page.screenshot({
          path: test.info().outputPath(`panel-${target}-390.png`),
        });
        const box = await rects(page, {
          ...EDITOR,
          panel: '[data-testid="workflow-node-panel"]',
          apply: '[data-testid="workflow-node-panel-apply"]',
        });
        await expect(page.getByTestId("workflow-node-panel")).toHaveAttribute("data-placement", "bottom");
        expect(Math.abs(box.panel!.top - box.canvas!.bottom), "the panel is not right under the canvas").toBeLessThanOrEqual(1);
        expect(Math.round(box.panel!.bottom)).toBe(Math.round(box.page!.bottom));
        expect(box.canvas!.height, "the graph above the panel is too small to show a card").toBeGreaterThanOrEqual(120);
        expect(overlap(box.tools!, box.panel!)).toBe(false);
        expect(await nodeInView(page, target), `${target} is not in view above the panel`).toEqual({ inside: true, hit: true });
        expect(box.apply!.height).toBeGreaterThanOrEqual(44);
        expect(box.apply!.bottom).toBeLessThanOrEqual(box.page!.bottom);
      }
      await expect(page.locator('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    });
  });

  test("[TC-PDFLOW-048] on a phone the node panel's text stays inside its padding", async ({ page, request }) => {
    await withTallWorkflow(request, async (id) => {
      await ready(page, `/workflows/${id}`);
      await expect(page.getByTestId("workflow-node")).toHaveCount(11);
      await openPanel(page, "ask");
      await page.screenshot({
        path: test.info().outputPath("panel-ask-390.png"),
      });
      expect(await textPastPadding(page), "text reaches into the panel's padding").toEqual([]);
      expect(await variableSentences(page)).toBe(0);
      await expect(page.getByTestId("workflow-node-panel-body").getByTestId("info-hint")).toHaveCount(3);
      await expect(page.getByTestId("workflow-node-panel-body").getByRole("button", { name: "Help: Values you can use" })).toHaveCount(1);
    });
  });
});
