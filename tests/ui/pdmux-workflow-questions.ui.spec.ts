import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";

/**
 * Who answers what the coding CLI asks while a task waits: the editor's panel offers an AI or a person, and with the
 * AI the two boxes; the run page lists each answer under the task's line, with the sentence for a question that went
 * to a person.
 *
 * Geometry, not presence: the select and both boxes sit inside the panel at a phone's width and are 44px tall there;
 * the list sits under its step's line, inside the timeline, and the one-line question never makes the page wider.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns it on and puts back
 * what it found. The decisions on the run page are a reply the test puts in place of the server's own.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const PROMPT = "Fix the failing test. When you are done, write DONE, BLOCKED or REVIEW on the first line of {{ task.resultPath }}";

/**
 * A person approves, a session is picked and the task runs. The run stops at the approval,
 * which is all this stack can do: a coding CLI to give the task to is the integrator's check.
 */
const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", name: "Go?", config: { title: "Start the task?", options: [{ id: "go", label: "Go" }] }, position: { x: 0, y: 128 } },
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" }, position: { x: 0, y: 256 } },
    {
      id: "task",
      type: "agent.task",
      name: "Fix the test",
      config: { text: PROMPT, result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }, { name: "blocked", pattern: "^BLOCKED\\b" }, { name: "review", pattern: "^REVIEW\\b" }], nudges: 1 },
      position: { x: 0, y: 384 },
    },
    { id: "ship", type: "notify", name: "Tell the team", config: { title: "Fixed" }, position: { x: 0, y: 544 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: "The task did not finish." }, position: { x: 288, y: 544 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "pick", when: "go" },
    { id: "e3", from: "pick", to: "task", when: "success" },
    { id: "e4", from: "task", to: "ship", when: "done" },
    { id: "e5", from: "task", to: "person", when: "blocked" },
    { id: "e6", from: "task", to: "person", when: "no-result" },
  ],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`task-${Date.now().toString(36)}`) } });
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
      out[key] = box && (box.width > 0 || box.height > 0) ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, selectors);
}

const within = (outer: Rect, inner: Rect): boolean => inner.left >= outer.left - 0.5 && inner.top >= outer.top - 0.5 && inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;

const QUESTION = "Which database should the migration use for the new reports table, and should it keep the old tables as they are until the data has moved?";
const DECISIONS = (start: number): Array<Record<string, unknown>> => [
  { at: new Date(start + 5_000).toISOString(), kind: "question", question: QUESTION, answer: "2. Use Postgres", reason: "The task says the reports table lives next to the others, which are in Postgres.", by: "ai", costUsd: 0.012, durationMs: 1800 },
  { at: new Date(start + 20_000).toISOString(), kind: "permission", question: "Delete the build folder?", answer: "", reason: "A deletion needs a person.", by: "person", costUsd: null, durationMs: null },
];

test("[TC-PDWEB-369] the panel says who answers the CLI and the run page lists the answers", { tag: "@exclusive" }, async ({ browser, page, request }) => {
  test.setTimeout(180_000);
  await withWorkflow(request, async (workflowId) => {
    for (const width of [1440, 390]) {
      // The pointer decides a control's size, the width only the layout (`tap-target` is `(pointer: coarse)`):
      // the phone is a touch screen, so its controls are measured at a finger's size.
      const phone = width < 600 ? await browser.newContext({ baseURL: test.info().project.use.baseURL, storageState: await page.context().storageState(), viewport: { width, height: 844 }, hasTouch: true, isMobile: true }) : null;
      const view = phone ? await phone.newPage() : page;
      if (!phone) await view.setViewportSize({ width, height: 900 });
      await ready(view, `/workflows/${workflowId}`);
      await view.locator('[data-testid="workflow-node"][data-node-id="task"]').click();
      const panel = view.getByTestId("workflow-node-panel");
      await expect(panel.locator('[data-testid="workflow-field-section"][data-section="taskQuestions"]')).toBeVisible();
      const by = panel.getByTestId("workflow-questions-by");
      await by.scrollIntoViewIfNeeded();
      // The definition names no `questions`: a person answers, and the AI's two boxes are not there.
      await expect(panel.getByTestId("workflow-questions-rules")).toHaveCount(0);
      await by.click();
      await view.getByRole("option").first().click();
      const rules = panel.getByTestId("workflow-questions-rules");
      const max = panel.getByTestId("workflow-questions-max");
      await expect(rules).toBeVisible();
      await expect(max).toBeVisible();
      await rules.fill("Never delete anything.");
      await max.fill("99");
      await view.screenshot({ path: test.info().outputPath(`questions-panel-${width}.png`) });
      const box = await rects(view, { panel: '[data-testid="workflow-node-panel"]', by: '[data-testid="workflow-questions-by"]', rules: '[data-testid="workflow-questions-rules"]', max: '[data-testid="workflow-questions-max"]' });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      for (const key of ["by", "rules", "max"]) expect(within(box.panel!, box[key]!), `${key} leaves the panel at ${width}`).toBe(true);
      if (width < 600) for (const key of ["by", "max"]) expect(box[key]!.height, `${key} is under 44px at ${width}`).toBeGreaterThanOrEqual(43.5);
      expect(await view.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await phone?.close();
    }
  });

  await withWorkflow(request, async (workflowId) => {
    let runId = "";
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string }> } }).run.steps.find((step) => step.nodeId === "ask")?.status, { timeout: 20_000 })
      .toBe("waiting");
    await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await fetchRoute(route);
      const body = await runInAnswer<{ run: { status: string; steps: Array<Record<string, unknown>> } }>(route, response);
      if (!body) return;
      if (body.run.status === "cancelled") {
        const start = Date.now() - 120_000;
        body.run.steps.push({
          id: "mock-task", nodeId: "task", nodeType: "agent.task", status: "succeeded", attempt: 1, branch: "done", code: null, message: null,
          output: { outcome: "done", nudges: 0, decisions: DECISIONS(start), held: "judge", costUsd: 0.012 },
          hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: new Date(start).toISOString(), startedAt: new Date(start).toISOString(), finishedAt: new Date(start + 60_000).toISOString(),
        });
      }
      await route.fulfill({ response, json: body });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-timeline-decision")).toHaveCount(0);
    await page.getByTestId("workflow-run-cancel").click();
    await page.getByTestId("workflow-run-cancel-confirm-confirm").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      const rows = page.getByTestId("workflow-timeline-decision");
      await expect(rows).toHaveCount(2, { timeout: 15_000 });
      expect(await rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-by")))).toEqual(["ai", "person"]);
      await expect(page.getByTestId("workflow-timeline-decision-answer").first()).toHaveText("2. Use Postgres");
      await expect(page.getByTestId("workflow-timeline-decision-held")).toBeVisible();
      expect(await page.getByTestId("workflow-timeline-decision-question").first().getAttribute("title")).toBe(QUESTION);
      // The question is one line: it is cut, not wrapped.
      const height = await page.getByTestId("workflow-timeline-decision-question").first().evaluate((element) => element.getBoundingClientRect().height);
      expect(height, "the question wraps").toBeLessThan(20);
      await page.screenshot({ path: test.info().outputPath(`questions-run-${width}.png`), fullPage: true });
      const box = await rects(page, { timeline: '[data-testid="workflow-timeline"]', line: '[data-testid="workflow-timeline-entry"][data-node-id="task"]', list: '[data-testid="workflow-timeline-decisions"]' });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(box.list!.top, "the list is not under its step").toBeGreaterThanOrEqual(box.line!.bottom - 0.5);
      expect(within(box.timeline!, box.list!), "the list leaves the timeline").toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });
});
