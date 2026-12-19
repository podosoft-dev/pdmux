import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { openStepLine } from "../helpers/workflow-step";

/**
 * A task step (`agent.task`): the editor shows its outcomes as branches and edits them in the
 * panel, under the result and reminder headings; the run page lists what the task did under
 * its one timeline line, and says what it came to in one sentence.
 *
 * Geometry, not presence: each outcome row's name and pattern boxes are side by side, both
 * wider than nothing, inside the panel; the sub-entries sit under their step's line, inside the
 * timeline, at a phone's width too.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found.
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

test("[TC-PDWEB-204] the editor shows a task's outcomes as branches and edits them under its result heading", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await ready(page, `/workflows/${workflowId}`);
      // The branches read as the author's names; `done` is not a repeat group's "when done".
      const blocked = page.locator('[data-testid="workflow-edge"][data-source="task"][data-when="blocked"]');
      await expect(blocked).toBeVisible();
      await expect(blocked.getByTestId("workflow-edge-condition")).toHaveText("blocked");
      await expect(page.locator('[data-testid="workflow-edge"][data-source="task"][data-when="done"]').getByTestId("workflow-edge-condition")).toHaveText("done");
      await blocked.getByTestId("workflow-edge-condition").click();
      const offered = await page.getByTestId("workflow-edge-condition-option").evaluateAll((items) => items.map((item) => item.getAttribute("data-when")));
      expect(offered).toEqual(expect.arrayContaining(["done", "blocked", "review", "no-result", "waiting", "interrupted", "intervened"]));
      await page.keyboard.press("Escape");

      await page.locator('[data-testid="workflow-node"][data-node-id="task"]').click();
      const panel = page.getByTestId("workflow-node-panel");
      await expect(panel).toBeVisible();
      await expect(panel.locator('[data-testid="workflow-field-section"][data-section="taskResult"]')).toBeVisible();
      await expect(panel.locator('[data-testid="workflow-field-section"][data-section="taskNudges"]')).toBeVisible();
      await expect(panel.getByTestId("workflow-outcome-row")).toHaveCount(3);
      await panel.getByTestId("workflow-outcome-row").last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`task-panel-${width}.png`) });
      // ⚠ The row measured is the one on screen. Each outcome has its names in other languages under it, so at a
      // phone's height the list is taller than the panel and the last row scrolled in leaves the first above it.
      await panel.getByTestId("workflow-outcome-row").first().scrollIntoViewIfNeeded();

      const box = await rects(page, {
        panel: '[data-testid="workflow-node-panel"]',
        name: '[data-testid="workflow-outcome-row"]:nth-child(1) [data-testid="workflow-outcome-name"]',
        pattern: '[data-testid="workflow-outcome-row"]:nth-child(1) [data-testid="workflow-outcome-pattern"]',
      });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(box.name!.width, "the outcome's name box is too narrow to read").toBeGreaterThan(48);
      expect(box.pattern!.width, "the pattern box is narrower than the name").toBeGreaterThan(box.name!.width);
      expect(box.name!.right, "the name and the pattern overlap").toBeLessThanOrEqual(box.pattern!.left + 0.5);
      expect(within(box.panel!, box.pattern!), "the pattern box leaves the panel").toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }

    // Adding and removing a row; a task that reads no result shows neither outcomes nor reminders.
    const panel = page.getByTestId("workflow-node-panel");
    await panel.getByTestId("workflow-outcome-add").click();
    await expect(panel.getByTestId("workflow-outcome-row")).toHaveCount(4);
    await panel.getByTestId("workflow-outcome-remove").last().click();
    await expect(panel.getByTestId("workflow-outcome-row")).toHaveCount(3);
    await panel.locator('[data-testid="workflow-field"][data-field="result"] [data-testid="workflow-field-select"]').click();
    await page.getByRole("option").first().click();
    await expect(panel.getByTestId("workflow-outcomes")).toHaveCount(0);
    await expect(panel.locator('[data-testid="workflow-field"][data-field="nudges"]')).toHaveCount(0);
  });
});

/** What the engine keeps on a task that read nothing, reminded once and then read `review` (as `TC-PDFLOW-187` records it). */
const ACTIONS = (at: number): Array<Record<string, string>> => [
  { what: "prompt", at: new Date(at).toISOString(), outcome: "sent" },
  { what: "turn", at: new Date(at + 60_000).toISOString(), outcome: "idle" },
  { what: "read", at: new Date(at + 61_000).toISOString(), outcome: "no-result", reason: "missing" },
  { what: "nudge", at: new Date(at + 62_000).toISOString(), outcome: "sent" },
  { what: "turn", at: new Date(at + 90_000).toISOString(), outcome: "idle" },
  { what: "read", at: new Date(at + 91_000).toISOString(), outcome: "review" },
];

const HELD = { hostId: "00000000-0000-4000-8000-0000000c0de1", hostLabel: "build-1", backend: "native", sessionKey: "native-claude-work", sessionName: "claude-work" };

/**
 * ⚠ MOCKED: a run whose task a real coding CLI finished is not something this stack can make.
 * The run is real and is really cancelled at its approval; the browser's reads of it after the
 * cancel carry the pick and the task as the engine records them. The first paint is the
 * server's and has neither, so the sub-entries appearing is the page reading the run again.
 */
test("[TC-PDWEB-205] a run lists what a task did under its line and says what it came to", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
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
        const at = (ms: number): string => new Date(start + ms).toISOString();
        body.run.steps.push(
          { id: "mock-pick", nodeId: "pick", nodeType: "session.pick", status: "succeeded", attempt: 1, branch: "success", code: null, message: null, output: HELD, hostId: HELD.hostId, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at(0), startedAt: at(0), finishedAt: at(0) },
          {
            id: "mock-task", nodeId: "task", nodeType: "agent.task", status: "succeeded", attempt: 1, branch: "review", code: null, message: null,
            output: { outcome: "review", value: "REVIEW the fix touches the parser", nudges: 1, sentAt: at(62_000), sessionKey: HELD.sessionKey, path: `.cache/pdmux-tasks/${runId}/task-p0-a1.txt`, actions: ACTIONS(start) },
            hostId: HELD.hostId, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at(0), startedAt: at(0), finishedAt: at(91_000),
          },
        );
      }
      await route.fulfill({ response, json: body });
    });

    // One load: the first paint is the server's and has no task, so the page that reads the run
    // again after the cancel is the one measured, at both widths.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-timeline-action")).toHaveCount(0);
    await page.getByTestId("workflow-run-cancel").click();
    await page.getByTestId("workflow-run-cancel-confirm-confirm").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      const line = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="task"]');
      await expect(line).toHaveCount(1, { timeout: 15_000 });
      const inner = page.getByTestId("workflow-timeline-action");
      await expect(inner).toHaveCount(6);
      expect(await inner.evaluateAll((items) => items.map((item) => item.getAttribute("data-what")))).toEqual(["prompt", "turn", "read", "nudge", "turn", "read"]);
      // Words, never the engine's names for them.
      expect(await page.getByTestId("workflow-timeline-actions").innerText()).not.toMatch(/no-result|missing|nudge/);

      await openStepLine(page, "task");
      const sentence = page.getByTestId("workflow-step-task-outcome");
      await expect(sentence).toBeVisible();
      await expect(sentence).toContainText("review");
      await expect(sentence).toContainText("REVIEW the fix touches the parser");
      // The task's working state is not listed as output: the timeline has the actions.
      await expect(page.locator('[data-testid="workflow-step-output"] dt', { hasText: /^actions$/ })).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath(`task-run-${width}.png`), fullPage: true });

      const box = await rects(page, {
        timeline: '[data-testid="workflow-timeline"]',
        line: '[data-testid="workflow-timeline-entry"][data-node-id="task"]',
        actions: '[data-testid="workflow-timeline-actions"]',
        last: '[data-testid="workflow-timeline-action"]:last-child',
        sentence: '[data-testid="workflow-step-task-outcome"]',
      });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(box.actions!.top, "the sub-entries are not under their step").toBeGreaterThanOrEqual(box.line!.bottom - 0.5);
      expect(box.actions!.left, "the sub-entries are not set in from their step").toBeGreaterThan(box.line!.left);
      expect(within(box.timeline!, box.actions!), "the sub-entries leave the timeline").toBe(true);
      expect(box.last!.height).toBeGreaterThan(0);
      expect(box.sentence!.width).toBeGreaterThan(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });
});
