import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openStepLine } from "../helpers/workflow-step";
import { startAfterEnabling } from "../helpers/workflows-switch";

/**
 * A dry run (`docs/WORKFLOWS.md` §dry runs): the run dialog's switch says what still runs for
 * real while it is on; the started run carries a quiet word on the runs list and on its page;
 * the step that would have notified says it was not sent, in the timeline and in its detail,
 * where what it would have sent reads as fields that wrap inside the panel.
 *
 * Geometry, not presence: the sentence and the rows have a box inside the dialog or the panel,
 * nothing scrolls the page sideways, at a desktop's width and a phone's.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found. A notify step is the write used: it needs no connection,
 * and in a dry run nothing reaches the notifier.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** Longer than a phone's panel is wide, with no line breaks: it must wrap at its spaces. */
const MESSAGE = "The nightly deploy of the payments service finished and every check on the staging hosts passed before the switch-over";

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [{ key: "build", label: "Build", type: "string", default: "v2" }],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "tell", type: "notify", name: "Tell the team", config: { title: "Deployed {{ inputs.build }}", message: MESSAGE, level: "warning" }, position: { x: 0, y: 128 } },
  ],
  edges: [{ id: "e1", from: "start", to: "tell", when: "success" }],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`dry-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rects(page: Page, selectors: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((all) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(all)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box && box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, selectors);
}

const within = (outer: Rect, inner: Rect): boolean => inner.left >= outer.left - 0.5 && inner.top >= outer.top - 0.5 && inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;

async function openRunDialog(page: Page, width: number): Promise<void> {
  // The editor's run button is a menu item below 900px.
  if (width >= 900) await page.getByTestId("workflow-test-run").click();
  else {
    await page.getByTestId("workflow-more").click();
    await page.getByTestId("workflow-test-run-menu").click();
  }
  await expect(page.getByTestId("workflow-run-dialog")).toBeVisible();
}

test("[TC-PDWEB-231] the run dialog's dry run switch says what still runs for real, and the run is marked", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await ready(page, `/workflows/${workflowId}`);
      await openRunDialog(page, width);
      await expect(page.getByTestId("workflow-run-dry-real")).toHaveCount(0);
      await page.getByTestId("workflow-run-dry-switch").click();
      await expect(page.getByTestId("workflow-run-dry-real")).toBeVisible();
      await expect(page.getByTestId("workflow-run-dry-real")).toContainText("it does not stop what runs on the host");
      await page.screenshot({ path: test.info().outputPath(`dry-dialog-${width}.png`) });
      const box = await rects(page, { dialog: '[data-testid="workflow-run-dialog"]', section: '[data-testid="workflow-run-dry"]', real: '[data-testid="workflow-run-dry-real"]', submit: '[data-testid="workflow-run-submit"]' });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(within(box.dialog!, box.real!), "the sentence leaves the dialog").toBe(true);
      expect(box.real!.height, "the sentence is one clipped line").toBeGreaterThan(20);
      expect(box.section!.bottom, "the switch sits under the start button").toBeLessThanOrEqual(box.submit!.top + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      // Closing and opening again starts from an ordinary run.
      await page.keyboard.press("Escape");
      await openRunDialog(page, width);
      await expect(page.getByTestId("workflow-run-dry-switch")).toHaveAttribute("aria-checked", "false");
      await page.keyboard.press("Escape");
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await openRunDialog(page, 1440);
    await page.getByTestId("workflow-run-dry-switch").click();
    await page.getByTestId("workflow-run-submit").click();
    await expect(page.getByTestId("workflow-run-dialog")).toBeHidden();
    let runId = "";
    await expect
      .poll(async () => {
        const runs = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs: Array<{ id: string; status: string; dryRun?: boolean }> };
        runId = runs.runs[0]?.id ?? "";
        return runs.runs[0] ? `${runs.runs[0].status}:${String(runs.runs[0].dryRun)}` : "none";
      }, { timeout: 30_000 })
      .toBe("succeeded:true");
    // The runs tab opens after a start; its row carries the word beside the state.
    const row = page.locator(`[data-testid="workflow-run-link"][data-run-id="${runId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("workflow-run-dry-word")).toHaveCount(1);

    await ready(page, `/workflows/runs/${runId}`);
    const word = page.getByTestId("workflow-run-header").getByTestId("workflow-run-dry-word");
    await expect(word).toBeVisible();
    const header = await rects(page, { word: '[data-testid="workflow-run-header"] [data-testid="workflow-run-dry-word"]', status: '[data-testid="workflow-run-header"] [data-testid="workflow-run-status"]' });
    expect(header.word, "the word has no box").not.toBeNull();
    if (header.status) expect(header.word!.left, "the word overlaps the state").toBeGreaterThanOrEqual(header.status.right - 0.5);
  });
});

test("[TC-PDWEB-232] a step a dry run held back says so, and what it would have sent wraps inside the panel", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    const started = await startAfterEnabling(request, workflowId, { inputs: {}, dryRun: true });
    expect(started.status(), await started.text()).toBe(202);
    const runId = ((await started.json()) as { run: { id: string; dryRun?: boolean } }).run.id;
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 30_000 })
      .toBe("succeeded");

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await ready(page, `/workflows/runs/${runId}`);
      const line = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="tell"]');
      await expect(line.getByTestId("workflow-timeline-not-sent")).toBeVisible();
      await openStepLine(page, "tell");
      const detail = page.getByTestId("workflow-step-would-send");
      await expect(detail).toHaveAttribute("data-kind", "notify");
      await expect(page.getByTestId("workflow-step-not-sent")).toBeVisible();
      await expect(detail.locator('[data-key="title"]')).toContainText("Deployed v2");
      await expect(detail.locator('[data-key="message"]')).toContainText(MESSAGE);
      await detail.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`dry-step-${width}.png`) });

      const box = await rects(page, {
        panel: '[data-testid="workflow-step-detail"]',
        message: '[data-testid="workflow-step-would-send"] [data-key="message"] pre',
        sentence: '[data-testid="workflow-timeline-entry"][data-node-id="tell"] [data-testid="workflow-timeline-not-sent"]',
        line: '[data-testid="workflow-timeline-entry"][data-node-id="tell"]',
      });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(within(box.panel!, box.message!), "the message leaves the step panel").toBe(true);
      expect(within(box.line!, box.sentence!), "the sentence leaves its timeline line").toBe(true);
      // Wrapped, not scrolled: the box is as wide as its text needs and no wider than the panel.
      const message = await page.locator('[data-testid="workflow-step-would-send"] [data-key="message"] pre').evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
      expect(message.scroll, "the message scrolls sideways instead of wrapping").toBeLessThanOrEqual(message.client);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });
});

test("[TC-PDWEB-427] [TC-PDWEB-428] a workflow that saves an issue offers its files to a dry run, and says what reads nothing without them", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  const hostId = hosts[0]?.id;
  test.skip(!hostId, "needs one host");
  await withWorkflow(request, async (plainId) => {
    // One that saves no issue has no files to ask about.
    await ready(page, `/workflows/${plainId}`);
    await openRunDialog(page, 1440);
    await page.getByTestId("workflow-run-dry-switch").click();
    await expect(page.getByTestId("workflow-run-dry-real")).toBeVisible();
    await expect(page.getByTestId("workflow-run-dry-files")).toHaveCount(0);

    const saving = {
      ...definition(`dry-files-${Date.now().toString(36)}`),
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "get", type: "issue.get", config: { connection: "tracker", issue: "acme/app#1", hostId, save: {} }, position: { x: 0, y: 120 } },
        { id: "judge", type: "agent.judge", config: { hostId, prompt: "Read issue.md", cwd: "{{ nodes.get.output.saved.path }}", choices: [{ id: "yes", description: "Clear enough" }, { id: "no", description: "Not clear" }] }, position: { x: 0, y: 240 } },
      ],
      edges: [{ id: "e1", from: "start", to: "get", when: "success" }, { id: "e2", from: "get", to: "judge", when: "success" }],
    };
    const created = await request.post("/api/workflows", { data: { definition: saving } });
    expect(created.status(), await created.text()).toBe(201);
    const workflowId = ((await created.json()) as { id: string }).id;
    try {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
        await ready(page, `/workflows/${workflowId}`);
        await openRunDialog(page, width);
        await expect(page.getByTestId("workflow-run-dry-files")).toHaveCount(0);
        await page.getByTestId("workflow-run-dry-switch").click();
        const files = page.getByTestId("workflow-run-dry-files-switch");
        await expect(files).toHaveAttribute("aria-checked", "false");
        await expect(page.getByTestId("workflow-run-dry-files-unread")).toBeVisible();
        await page.screenshot({ path: test.info().outputPath(`dry-files-${width}.png`) });
        const box = await rects(page, { dialog: '[data-testid="workflow-run-dialog"]', row: '[data-testid="workflow-run-dry-files"]', unread: '[data-testid="workflow-run-dry-files-unread"]', submit: '[data-testid="workflow-run-submit"]' });
        for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
        expect(within(box.dialog!, box.row!), "the switch leaves the dialog").toBe(true);
        expect(box.unread!.bottom, "the sentence sits under the start button").toBeLessThanOrEqual(box.submit!.top + 0.5);
        await files.click();
        await expect(page.getByTestId("workflow-run-dry-files-unread")).toHaveCount(0);
        await expect(page.getByTestId("workflow-run-dry")).toContainText("goes only to a temporary folder");

        // Asked for each time: opening it again starts with both off.
        await page.keyboard.press("Escape");
        await openRunDialog(page, width);
        await page.getByTestId("workflow-run-dry-switch").click();
        await expect(files).toHaveAttribute("aria-checked", "false");
        await page.keyboard.press("Escape");
      }
      // What the switch sends, without starting a run: no tracker is reached and no host is written to.
      await page.setViewportSize({ width: 1440, height: 900 });
      await ready(page, `/workflows/${workflowId}`);
      let sent: unknown = null;
      await page.route(`**/api/workflows/${workflowId}/runs`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        sent = route.request().postDataJSON();
        await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ code: "FORBIDDEN", message: "Stopped by the test", details: null }) });
      });
      await openRunDialog(page, 1440);
      await page.getByTestId("workflow-run-dry-switch").click();
      await page.getByTestId("workflow-run-dry-files-switch").click();
      await page.getByTestId("workflow-run-submit").click();
      // The dialog starts from the workflow's input defaults and sends them with the two switches.
      await expect.poll(() => sent).toEqual({ inputs: { build: "v2" }, dryRun: true, dryRunFiles: true });
    } finally {
      await request.delete(`/api/workflows/${workflowId}`);
    }
  });
});
