import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { ready } from "../helpers/pdmux-hydration";
import { expectLabelsClear } from "../helpers/workflow-labels";

/**
 * A branch name that has no clear place on its line is folded (docs/WORKFLOWS.md "Where a branch name sits"): the
 * line shows the "+" alone in the editor and a small dot in a run, and the name is drawn whole above everything while
 * the line or its source card is hovered, focused or selected (on touch: selected).
 *
 * The graph is a card with three branches: `clear` straight on, and `b` and `c` both to one card to the
 * side. Their two runs turn 24px apart, so there is no room for two chips: the later branch (`c`) folds. The branch names
 * are the person's own words, the same in both languages, so the graph folds the same way in English and Korean.
 *
 * ⚠ EXCLUSIVE where a run starts: that needs the server-wide `workflowsEnabled` flag on, and puts back what it found.
 */

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  layout: "auto",
  nodes: [
    { id: "start", type: "trigger.manual", config: {} },
    { id: "ask", type: "approval", config: { title: "Start the fix?", options: [{ id: "ship", label: "Start" }, { id: "hold", label: "Hold" }] } },
    { id: "n1", type: "approval", config: { title: "Which way?", options: [{ id: "a", label: "Take the short way" }, { id: "b", label: "Take the long way" }, { id: "c", label: "Wait for the review" }] } },
    { id: "n2", type: "notify", config: { title: "Short" } },
    { id: "n3", type: "notify", config: { title: "Long" } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "n1", when: "ship" },
    { id: "n1-n2-a", from: "n1", to: "n2", when: "a" },
    { id: "n1-n3-b", from: "n1", to: "n3", when: "b" },
    { id: "n1-n3-c", from: "n1", to: "n3", when: "c" },
  ],
});

const group = (page: Page, when: string): Locator => page.locator(`[data-testid="workflow-edge"][data-source="n1"][data-when="${when}"]`);

async function box(locator: Locator): Promise<{ left: number; top: number; right: number; bottom: number; width: number; height: number }> {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  });
}

async function withWorkflow(request: APIRequestContext, body: (id: string) => Promise<void>): Promise<void> {
  const created = await request.post("/api/workflows", { data: { definition: definition(`folded-${Date.now().toString(36)}`) } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await body(id);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
}

async function open(page: Page, baseURL: string | undefined, locale: "en" | "ko", path: string): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: locale, url: baseURL ?? "http://localhost:5001" }]);
  await mockAppearance(page, null);
  await ready(page, path);
  await expect(group(page, "c")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(400);
}

/** The folded form as drawn: the "+" alone, the name for the tooltip, the reveal off until asked for. */
async function expectFoldedForm(page: Page, pointer: "mouse" | "touch", where: string): Promise<void> {
  const folded = group(page, "c");
  await expect(folded, `${where}: the later branch folds`).toHaveAttribute("data-folded", "true");
  await expect(group(page, "b"), `${where}: the first branch stays whole`).not.toHaveAttribute("data-folded", "true");
  await expect(folded.getByTestId("workflow-edge-condition"), `${where}: no chip on a folded line`).toHaveCount(0);
  await expect(folded.getByTestId("workflow-edge-reveal")).toHaveCount(0);
  const plus = folded.getByTestId("workflow-edge-insert");
  const size = await box(plus);
  // The canvas is zoomed to fit the graph on a small screen, and the plus with it.
  const zoom = await page.locator(".svelte-flow__viewport").evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).a);
  const want = (pointer === "touch" ? 36 : 24) * zoom;
  expect(Math.abs(size.width - want) <= 2 && Math.abs(size.height - want) <= 2, `${where}: the folded form is ${size.width}x${size.height}, not the ${want}px plus (zoom ${zoom})`).toBe(true);
  const groupBox = await box(folded);
  expect(groupBox.width, `${where}: the line's label box is the plus alone`).toBeLessThanOrEqual(size.width + 1);
  // The name is in the tooltip and in the accessible name, whole.
  const name = (await plus.getAttribute("title")) ?? "";
  expect(name.length, `${where}: the tooltip names the branch`).toBeGreaterThan(2);
  expect(await plus.getAttribute("aria-label"), `${where}: the accessible name starts with the branch name`).toContain(name);
  await expectLabelsClear(page, where);
}

/** The name drawn whole above everything: a chip, entirely on screen, with nothing else on top of its middle. */
async function expectRevealed(page: Page, where: string): Promise<void> {
  const reveal = group(page, "c").getByTestId("workflow-edge-reveal");
  await expect(reveal, `${where}: the name is shown`).toBeVisible();
  const rect = await box(reveal);
  const viewport = page.viewportSize()!;
  expect(rect.left >= 0 && rect.right <= viewport.width && rect.top >= 0 && rect.bottom <= viewport.height, `${where}: the revealed name is whole on screen ${JSON.stringify(rect)}`).toBe(true);
  const covering = await reveal.evaluate((element) => {
    // A point in the left quarter of the name: the canvas draws its own credit over the lower right corner, and the
    // name cannot rise above it (the canvas's viewport is a stacking context under the canvas's panels).
    const at = element.getBoundingClientRect();
    const hit = document.elementFromPoint(at.left + at.width / 4, at.top + at.height / 2);
    if (hit !== null && element.contains(hit)) return "";
    // Exactly two things may sit over a revealed name, and both are known limits of the canvas: on a phone the node panel is
    // a bottom sheet over the lower canvas, and the library draws its credit in the lower right corner. Both are above the
    // label layer, which is a stacking context under them. Any other overlay is a clash and fails here.
    if (hit !== null && hit.closest('[data-testid="workflow-node-panel"], .svelte-flow__attribution') !== null) return "";
    return hit === null ? "nothing" : `${hit.tagName.toLowerCase()}.${String(hit.getAttribute("class")).slice(0, 80)}[${hit.getAttribute("data-testid") ?? ""}]`;
  });
  expect(covering, `${where}: something covers the revealed name`).toBe("");
}

for (const locale of ["en", "ko"] as const) {
  test(`[TC-PDFLOW-349] a folded name is the plus alone in the editor and shows whole on hover and on focus, with a mouse, in ${locale}`, async ({ page, request, baseURL }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(request, async (id) => {
      await open(page, baseURL, locale, `/workflows/${id}`);
      await expectFoldedForm(page, "mouse", `1440 ${locale}`);
      await page.screenshot({ path: test.info().outputPath(`folded-1440-${locale}.png`) });
      // Pointer over the line's plus: the name shows; pointer away: it folds again.
      const plus = group(page, "c").getByTestId("workflow-edge-insert");
      await plus.hover();
      await expectRevealed(page, `hover ${locale}`);
      await page.screenshot({ path: test.info().outputPath(`folded-hover-1440-${locale}.png`) });
      await page.mouse.move(5, 5);
      await expect(group(page, "c").getByTestId("workflow-edge-reveal")).toHaveCount(0);
      // Over the source card: the names of its lines show.
      await page.locator('[data-testid="workflow-node"][data-node-id="n1"]').hover();
      await expectRevealed(page, `card hover ${locale}`);
      await page.mouse.move(5, 5);
      await expect(group(page, "c").getByTestId("workflow-edge-reveal")).toHaveCount(0);
      // Keyboard focus on the plus.
      await plus.focus();
      await expectRevealed(page, `focus ${locale}`);
      await plus.blur();
      await expect(group(page, "c").getByTestId("workflow-edge-reveal")).toHaveCount(0);
    });
  });
}

test.describe("on a phone, with touch", () => {
  test.use({ ...iphone, viewport: { width: 390, height: 844 } });

  for (const locale of ["en", "ko"] as const) {
    test(`[TC-PDFLOW-350] a folded name is the plus alone with a finger and shows whole only when its card is selected, in ${locale}`, async ({ page, request, baseURL }) => {
      test.setTimeout(90_000);
      await withWorkflow(request, async (id) => {
        await open(page, baseURL, locale, `/workflows/${id}`);
        await expectFoldedForm(page, "touch", `390 ${locale}`);
        await page.screenshot({ path: test.info().outputPath(`folded-390-${locale}.png`) });
        // A finger has no hover: the name waits for the card to be selected.
        await expect(group(page, "c").getByTestId("workflow-edge-reveal")).toHaveCount(0);
        await page.locator('[data-testid="workflow-node"][data-node-id="n1"]').tap();
        await expectRevealed(page, `selected ${locale}`);
        await page.screenshot({ path: test.info().outputPath(`folded-selected-390-${locale}.png`) });
      });
    });
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`[TC-PDFLOW-352] the chip and the plus of a line are filled opaque, so their own line never shows through the text, in ${scheme}`, async ({ page, request, baseURL }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(request, async (id) => {
      await page.context().addCookies([{ name: "locale", value: "en", url: baseURL ?? "http://localhost:5001" }]);
      await mockAppearance(page, { theme: scheme, locale: "en" });
      await page.emulateMedia({ colorScheme: scheme });
      await ready(page, `/workflows/${id}`);
      await expect(group(page, "c")).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(400);
      // The alpha of the computed fill, read through a canvas so that any colour syntax the browser keeps is understood.
      const fills = await page.evaluate(() => {
        const pixel = document.createElement("canvas");
        pixel.width = pixel.height = 1;
        const context = pixel.getContext("2d", { willReadFrequently: true })!;
        const alphaOf = (color: string): number => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = "#000";
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return context.getImageData(0, 0, 1, 1).data[3]!;
        };
        const read = (testId: string): { what: string; fill: string; alpha: number }[] =>
          [...document.querySelectorAll(`[data-testid="${testId}"]`)].map((element) => {
            const fill = getComputedStyle(element).backgroundColor;
            return { what: `${testId} ${element.closest('[data-testid="workflow-edge"]')?.getAttribute("data-when") ?? ""}`, fill, alpha: alphaOf(fill) };
          });
        return [...read("workflow-edge-condition"), ...read("workflow-edge-insert")];
      });
      expect(fills.length, "chips and plusses were measured").toBeGreaterThan(3);
      expect(fills.filter((fill) => fill.alpha !== 255), `${scheme}: translucent fills`).toEqual([]);
      // Under the pointer too: the outline variant paints a translucent fill on hover in the dark, and the line behind is read through it.
      const hovered: { what: string; alpha: number }[] = [];
      for (const testId of ["workflow-edge-condition", "workflow-edge-insert"]) {
        const buttons = page.getByTestId(testId);
        for (let index = 0; index < Math.min(3, await buttons.count()); index++) {
          const button = buttons.nth(index);
          await button.scrollIntoViewIfNeeded();
          await button.hover({ force: true });
          await page.waitForTimeout(350);
          const alpha = await button.evaluate((element) => {
            const pixel = document.createElement("canvas");
            pixel.width = pixel.height = 1;
            const context = pixel.getContext("2d", { willReadFrequently: true })!;
            context.fillStyle = "#000";
            context.fillStyle = getComputedStyle(element).backgroundColor;
            context.fillRect(0, 0, 1, 1);
            return context.getImageData(0, 0, 1, 1).data[3]!;
          });
          hovered.push({ what: `${testId} #${index}`, alpha });
        }
      }
      expect(hovered.length, "chips and plusses were hovered").toBeGreaterThan(1);
      expect(hovered.filter((one) => one.alpha !== 255), `${scheme}: translucent fills under the pointer`).toEqual([]);
    });
  });
}

test("[TC-PDFLOW-351] in a run the folded name is a small dot with the name for its tooltip and accessible name, and shows whole when its card is hovered", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`folded-run-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await page.context().addCookies([{ name: "locale", value: "en", url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await ready(page, `/workflows/runs/${runId}`);
    // The run page opens its graph in a small card from the top; the branches of this graph are below that view, so widen it.
    await page.getByTestId("workflow-run-graph-size").click();
    await expect(group(page, "c")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    const folded = group(page, "c");
    await expect(folded).toHaveAttribute("data-folded", "true");
    const dot = folded.getByTestId("workflow-edge-dot");
    await expect(dot).toHaveCount(1);
    const size = await box(dot);
    expect(size.width, "the dot is small").toBeLessThanOrEqual(12);
    expect(size.width, "the dot is drawn").toBeGreaterThanOrEqual(6);
    expect(await dot.getAttribute("aria-label"), "the dot's accessible name is the branch's").toBe(await dot.getAttribute("title"));
    expect((await dot.getAttribute("aria-label"))!.length).toBeGreaterThan(2);
    await expect(folded.getByTestId("workflow-edge-insert")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("folded-run-1440.png") });
    await page.locator('[data-testid="workflow-node"][data-node-id="n1"]').hover();
    await expectRevealed(page, "run, card hover");
    await expectLabelsClear(page, "run view");
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
