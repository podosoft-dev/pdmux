import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";

/**
 * The canvas editor, driven the way a person drives it: nodes from the palette, a node
 * put on a connection, a connection drawn between two handles, the Delete key, the
 * settings sheet's generated form, the parser's problems on the node and under the field,
 * and Save making the next version. Nothing runs, so no host is touched.
 */

type Definition = { name: string; nodes: { id: string; type: string; config: Record<string, unknown> }[]; edges: { id: string; from: string; to: string; when: string }[] };
type Detail = { id: string; currentVersion: number; definition: Definition };

async function detail(request: APIRequestContext, id: string): Promise<Detail> {
  const response = await request.get(`/api/workflows/${id}`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { workflow: Detail }).workflow;
}

function node(page: Page, type: string): Locator {
  return page.locator(`[data-testid="workflow-node"][data-node-type="${type}"]`);
}

async function addNode(page: Page, type: string): Promise<void> {
  await page.getByTestId("workflow-add-node").click();
  const menu = page.getByTestId("workflow-add-node-menu");
  await expect(menu.getByTestId("workflow-palette-item").first()).toBeVisible();
  // Each description truncates inside the menu; an `auto` grid track once widened it to 442px in a 288px menu.
  const width = await menu.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);
  await menu.locator(`[data-testid="workflow-palette-item"][data-node-type="${type}"]`).click();
  await expect(page.getByTestId("workflow-node-sheet")).toBeVisible();
}

async function closeSheet(page: Page): Promise<void> {
  await page.getByTestId("workflow-node-sheet-done").click();
  await expect(page.getByTestId("workflow-node-sheet")).toBeHidden();
}

async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("[TC-PDFLOW-014] the canvas editor builds a graph, shows the parser's problems and saves a new version", async ({ page, request }) => {
  test.setTimeout(90_000);
  const name = `editor-${Date.now()}`;
  const created = await request.post("/api/workflows", {
    data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(1);
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 1");

    // The canvas fills the room under the toolbar instead of collapsing to nothing.
    const frame = (await page.getByTestId("workflow-canvas-frame").boundingBox())!;
    expect(frame.width).toBeGreaterThan(600);
    expect(frame.height).toBeGreaterThan(300);
    const card = (await node(page, "trigger.manual").boundingBox())!;
    expect(card.width).toBeGreaterThan(100);
    expect(card.height).toBeGreaterThan(30);

    // A node added while another is selected follows it.
    await node(page, "trigger.manual").click();
    await expect(page.getByTestId("workflow-trigger-type")).toBeVisible();
    await closeSheet(page);
    await addNode(page, "session.pick");
    await closeSheet(page);
    await addNode(page, "agent.start");

    // The sheet is a real panel, and the parser's problem sits under its field.
    const sheet = (await page.getByTestId("workflow-node-sheet").boundingBox())!;
    expect(sheet.width).toBeGreaterThan(300);
    expect(sheet.height).toBeGreaterThan(400);
    const program = page.locator('[data-testid="workflow-field"][data-field="program"]');
    await expect(program).toHaveAttribute("data-invalid", "true");
    await expect(program.getByTestId("workflow-field-problem")).toHaveText("Required.");
    await expect(node(page, "agent.start")).toHaveAttribute("data-problems", "1");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();

    // Program offers only coding CLIs; effort offers the chosen one's levels; model is free text.
    await program.getByTestId("workflow-field-program").click();
    const options = page.getByTestId("workflow-program-option");
    await expect(options.first()).toBeVisible();
    const offered = (await options.allTextContents()).map((text) => text.trim());
    expect(offered.length).toBeGreaterThan(0);
    for (const id of offered) expect(["claude", "codex", "opencode", "gemini"]).toContain(id);
    const chosen = offered.includes("claude") ? "claude" : offered[0]!;
    await options.filter({ hasText: chosen }).click();
    await expect(program).toHaveAttribute("data-invalid", "false");
    if (chosen === "claude") {
      await page.getByTestId("workflow-field-effort").click();
      await page.getByRole("option", { name: "high", exact: true }).click();
      await expect(page.getByTestId("workflow-field-effort")).toHaveText("high");
    }
    await page.locator('[data-testid="workflow-field"][data-field="model"] input').fill("opus");
    await closeSheet(page);
    await expect(node(page, "agent.start")).toHaveAttribute("data-problems", "0");
    await expect(page.getByTestId("workflow-problems")).toHaveAttribute("data-count", "0");
    await expect(page.locator('[data-testid="workflow-edge"]')).toHaveCount(2);

    // "+" on the first connection puts a node between its two ends.
    await page.locator('[data-testid="workflow-edge"][data-edge-id="e1"] [data-testid="workflow-edge-insert"]').click();
    await page.locator('[data-testid="workflow-edge-insert-menu"] [data-testid="workflow-palette-item"][data-node-type="delay"]').click();
    await closeSheet(page);
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    await expect(page.locator('[data-testid="workflow-edge"]')).toHaveCount(3);

    // The Delete key removes it; the pick it fed is then unreachable, and says so.
    await node(page, "delay").click();
    await closeSheet(page);
    await page.keyboard.press("Delete");
    await expect(node(page, "delay")).toHaveCount(0);
    await expect(node(page, "session.pick")).not.toHaveAttribute("data-problems", "0");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();

    // Drawing a connection from the trigger's handle to the pick's puts it back.
    const from = await centre(node(page, "trigger.manual").locator(".svelte-flow__handle.source"));
    const to = await centre(node(page, "session.pick").locator(".svelte-flow__handle.target"));
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByTestId("workflow-problems")).toHaveAttribute("data-count", "0");

    // The JSON view shows the same draft.
    await page.getByTestId("workflow-json-open").click();
    await expect(page.getByTestId("workflow-json-text")).toHaveValue(/"agent\.start"/);
    await page.keyboard.press("Escape");

    // Save makes version 2, holding exactly what the canvas shows.
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    await expect(page.getByTestId("workflow-test-run")).toBeDisabled();
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
    const saved = await detail(request, id);
    expect(saved.currentVersion).toBe(2);
    expect(saved.definition.nodes.map((entry) => entry.type).sort()).toEqual(["agent.start", "session.pick", "trigger.manual"]);
    const types = new Map(saved.definition.nodes.map((entry) => [entry.id, entry.type] as const));
    expect(saved.definition.edges.map((edge) => `${types.get(edge.from)}>${types.get(edge.to)}`).sort()).toEqual(["session.pick>agent.start", "trigger.manual>session.pick"]);
    expect(saved.definition.nodes.find((entry) => entry.type === "agent.start")?.config).toMatchObject({ program: chosen, model: "opus" });
    await expect(page.getByTestId("workflow-test-run")).toBeEnabled();
    // No part of the editor pushed the page sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // Leaving with unsaved work asks; staying keeps the draft, leaving drops it.
    await page.getByTestId("workflow-tab-settings").click();
    await page.getByTestId("workflow-settings-name").fill(`${name} renamed`);
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    await page.getByTestId("workflow-back").click();
    const leave = page.getByTestId("workflow-leave");
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "Cancel" }).click();
    await expect(page).toHaveURL(new RegExp(`/workflows/${id}$`));
    await expect(page.getByTestId("workflow-settings-name")).toHaveValue(`${name} renamed`);
    await page.getByTestId("workflow-back").click();
    await page.getByTestId("workflow-leave-confirm").click();
    await expect(page).toHaveURL(/\/workflows$/);
    expect((await detail(request, id)).definition.name).toBe(name);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});
