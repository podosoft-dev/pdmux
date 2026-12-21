import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { ready } from "../helpers/pdmux-hydration";
import { openStepLine, stepLine } from "../helpers/workflow-step";

/** Both calls reach both steps. The run is dry so no message leaves the stack. */
function example(): Record<string, unknown> {
  return {
    schema: "pdmux.workflow/v1",
    name: `Check progress ${Date.now()}`,
    inputs: [],
    blocks: [{
      id: "report", name: "Progress", inputs: ["why"], entry: "check",
      nodes: [
        { id: "check", name: "Check title", type: "condition", config: { left: "{{ block.why }}", op: "exists" } },
        { id: "tell", name: "Tell the team", type: "notify", config: { title: "{{ block.why }}" } },
      ],
      edges: [{ id: "send", from: "check", to: "tell", when: "true" }],
      exits: [{ from: "tell", when: "success", result: "done" }],
    }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "build", name: "Build", type: "block.call", config: { block: "report", inputs: { why: "Built" } } },
      { id: "review", name: "Review", type: "block.call", config: { block: "report", inputs: { why: "Reviewed" } } },
    ],
    edges: [
      { id: "begin", from: "start", to: "build", when: "success" },
      { id: "finish", from: "build", to: "review", when: "done" },
    ],
  };
}

/** Check both switches before and after a fold, including their distance from adjacent rows. */
async function measure(page: Page, width: number): Promise<void> {
  const measured = await page.getByTestId("workflow-run-timeline").evaluate((timeline) => {
    const rect = timeline.getBoundingClientRect();
    const rows = [...timeline.querySelectorAll<HTMLElement>("ol > li > button")];
    const problems: string[] = [];
    let bottom = rect.top;
    for (const button of rows) {
      const box = button.getBoundingClientRect();
      if (box.top < bottom - 1 || box.left < rect.left - 1 || box.right > rect.right + 1 || box.width < 44 || box.height < 24) problems.push("overlap or clipping");
      if (button.dataset.testid === "workflow-timeline-block") {
        if (matchMedia("(pointer: coarse)").matches && box.height < 44) problems.push("small touch target");
        if (button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1) problems.push("clipped switch");
      }
      bottom = box.bottom;
    }
    if (timeline.scrollWidth > timeline.clientWidth + 1 || rect.right > innerWidth + 1) problems.push("wide timeline");
    return { problems, rows: rows.length };
  });
  expect(measured.problems, `timeline at ${width}px`).toEqual([]);
  expect(measured.rows).toBeGreaterThanOrEqual(5);
}

// The workflows switch applies to the whole server. Restore it after the test.
for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "mouse", () => {
    test.use({ hasTouch: touch, isMobile: touch });
    test("[TC-PDAUTO-704] the timeline folds each block call independently", { tag: "@exclusive" }, async ({ page, request }) => {
      const capabilities = await request.get("/api/account/capabilities");
      expect(capabilities.ok()).toBe(true);
      const enabled = ((await capabilities.json()) as { appFlags?: { workflowsEnabled?: boolean } }).appFlags?.workflowsEnabled ?? false;
      let workflowId = "";
      let runId = "";
      try {
        expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
        const created = await request.post("/api/workflows", { data: { definition: example() } });
        expect(created.status(), await created.text()).toBe(201);
        workflowId = ((await created.json()) as { id: string }).id;
        await expect.poll(async () => {
          const result = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {}, dryRun: true } });
          if (result.status() === 202) runId = ((await result.json()) as { run: { id: string } }).run.id;
          return result.status();
        }, { timeout: 10_000 }).toBe(202);
        await expect.poll(async () => {
          const response = await request.get(`/api/workflows/runs/${runId}`);
          return ((await response.json()) as { run: { status: string } }).run.status;
        }, { timeout: 20_000 }).toBe("succeeded");
        await mockAppearance(page, { theme: "system", locale: "en" });
        const width = touch ? 390 : 1440;
        await page.setViewportSize({ width, height: 900 });
        await ready(page, `/workflows/runs/${runId}`);
        const calls = page.getByTestId("workflow-timeline-block");
        await expect(calls).toHaveCount(2);
        await expect(calls.first()).toContainText("Build");
        await expect(calls.last()).toContainText("Review");
        for (const w of [width, 820]) {
          await page.setViewportSize({ width: w, height: 900 });
          for (const colorScheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme });
            await measure(page, w);
            await page.screenshot({ path: test.info().outputPath(`blocks-${w}-${colorScheme}.png`) });
          }
        }
        await page.setViewportSize({ width, height: 900 });
        await openStepLine(page, "build__tell");
        await calls.first().click();
        await expect(calls.first()).toHaveAttribute("aria-expanded", "false");
        await expect(stepLine(page, "build__tell")).toHaveCount(0);
        await expect(stepLine(page, "build__check")).toHaveCount(0);
        await expect(stepLine(page, "review__check")).toBeVisible();
        await expect(stepLine(page, "review__tell")).toBeVisible();
        await measure(page, width);
        await page.screenshot({ path: test.info().outputPath(`folded-${width}.png`) });
        await calls.last().click();
        await calls.first().click();
        await expect(stepLine(page, "review__tell")).toHaveCount(0);
        await expect(stepLine(page, "build__tell")).toHaveAttribute("aria-expanded", "false");
        await expect(stepLine(page, "start")).toBeVisible();
      } finally {
        if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
        if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
        expect((await request.put("/api/account/settings", { data: { workflowsEnabled: enabled } })).ok()).toBe(true);
      }
    });
  });
}
