import { devices, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";

const { defaultBrowserType: _engine, ...phone } = devices["iPhone 13"];

async function checkPanel(page: Page, width: number): Promise<void> {
  const panel = page.getByTestId("workflow-block-panel");
  const fields = page.getByTestId("workflow-block-fields");
  await expect(panel).toBeVisible();
  const frame = (await page.getByTestId("workflow-canvas-frame").boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(box.width).toBeGreaterThan(200);
  expect(box.height).toBeGreaterThan(150);
  expect(frame.height).toBeGreaterThan(100);
  expect(frame.width).toBeGreaterThan(100);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(frame.x + frame.width <= box.x + 1 || frame.y + frame.height <= box.y + 1).toBe(true);
  const layout = await fields.evaluate((element) => ({
    overflow: element.scrollWidth - element.clientWidth,
    height: element.clientHeight, content: element.scrollHeight,
    coarse: matchMedia("(pointer: coarse)").matches,
  }));
  expect(layout.overflow).toBeLessThanOrEqual(1);
  expect(layout.height).toBeGreaterThan(40);
  expect(layout.content).toBeGreaterThanOrEqual(layout.height);
  for (const id of ["workflow-block-input-add", "workflow-block-delete", "workflow-block-done"]) {
    const button = (await page.getByTestId(id).boundingBox())!;
    expect(button.height).toBeGreaterThanOrEqual(layout.coarse ? 44 : 28);
    expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width + 1);
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: test.info().outputPath(`workflow-block-${width}-${colorScheme}.png`) });
  }
}

for (const narrow of [false, true]) {
  test.describe(narrow ? "phone" : "desktop", () => {
    const viewport = narrow ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    test.use(narrow ? { ...phone, viewport } : { viewport });

    test("[TC-PDAUTO-703] draw a block, call it twice, reopen the original and guard a used block", async ({ page, request }) => {
      test.setTimeout(90_000);
      await mockAppearance(page, null);
      const name = `block-${Date.now()}`;
      const made = await request.post("/api/workflows", {
        data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
      });
      expect(made.ok(), await made.text()).toBe(true);
      const { id } = (await made.json()) as { id: string };
      const open = async (): Promise<void> => {
        await page.getByTestId("workflow-more").click();
        await page.getByTestId("workflow-blocks").click();
      };
      const add = page.getByTestId("workflow-add-node");
      const apply = page.getByTestId("workflow-node-panel-apply");
      const save = page.getByTestId("workflow-save");
      const finish = page.getByTestId("workflow-block-done");
      const calls = page.locator('[data-testid="workflow-node"][data-node-type="block.call"]');
      try {
        await ready(page, `/workflows/${id}`);
        await expect(page.getByTestId("workflow-node")).toHaveCount(1);
        await open();
        await expect(page.getByTestId("workflow-block-empty")).toBeVisible();
        await page.locator("#workflow-block-name").fill("Report progress");
        await page.locator("#workflow-block-input").fill("why");
        await page.getByTestId("workflow-block-input-add").click();
        await add.click();
        await expect(page.getByTestId("workflow-block-pick")).toHaveCount(0);
        await expect(page.locator('[data-testid="workflow-palette-item"][data-node-type="trigger.manual"]')).toHaveCount(0);
        await page.locator('[data-testid="workflow-palette-item"][data-node-type="notify"]').click();
        await page.locator('[data-testid="workflow-field"][data-field="title"]').getByTestId("workflow-field-input").fill("{{ block.why }}");
        await apply.click();
        await expect(page.getByTestId("workflow-block-result")).toHaveValue("done");
        await finish.click();
        await page.getByTestId("workflow-node").first().click();
        await apply.click();
        for (const why of ["First report", "Second report"]) {
          await add.click();
          await page.getByTestId("workflow-block-pick").click();
          await page.getByTestId("workflow-call-input").fill(why);
          await apply.click();
        }
        await expect(calls).toHaveCount(2);
        await save.click();
        await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
        await ready(page, `/workflows/${id}`);
        await expect(calls).toHaveCount(2);
        await calls.first().click();
        await expect(page.getByTestId("workflow-call-input")).toHaveValue("First report");
        await page.getByTestId("workflow-call-edit").click();
        await expect(page.getByTestId("workflow-block-delete")).toBeDisabled();
        await expect(page.locator("#workflow-block-name")).toHaveValue("Report progress");
        await checkPanel(page, viewport.width);
        await page.locator("#workflow-block-name").fill("Updated report");
        await finish.click();
        await save.click();
        await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
        const saved = await request.get(`/api/workflows/${id}`);
        expect(saved.ok()).toBe(true);
        const { workflow } = await saved.json();
        expect(workflow.definition).toMatchObject({
          blocks: [{ name: "Updated report", inputs: ["why"], nodes: [{ type: "notify", config: { title: "{{ block.why }}" } }] }],
          nodes: [{ id: "start" }, { type: "block.call", config: { inputs: { why: "First report" } } }, { type: "block.call", config: { inputs: { why: "Second report" } } }],
          edges: [{ from: "start" }, { when: "done" }],
        });
      } finally {
        await request.delete(`/api/workflows/${id}`);
      }
    });
  });
}
