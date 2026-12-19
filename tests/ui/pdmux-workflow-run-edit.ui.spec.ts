import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { pickStepAhead } from "../helpers/workflow-step";

/**
 * A person changes a run while it runs, from its screen: a step still ahead is edited in the
 * editor's own sheet, a manual step is put before it, another is taken out — each marked on
 * the graph and in the timeline as a person's change — and a step the run has taken offers
 * none of it. The run pauses and resumes, and a failure that ended a run is skipped.
 *
 * The workflows touch no host: approvals, delays and a condition.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type RunView = { id: string; status: string; revision: number; steps: Array<{ id: string; nodeId: string; status: string }>; changes: Array<{ action: string }> };

const pos = (y: number): { x: number; y: number } => ({ x: 0, y });

const ahead = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: pos(0) },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }] }, position: pos(110) },
    { id: "note", type: "delay", name: "Wait a moment", config: { ms: 1_000 }, position: pos(220) },
    { id: "tail", type: "delay", name: "Wait again", config: { ms: 1_000 }, position: pos(330) },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "note", when: "ship" },
    { id: "e3", from: "note", to: "tail", when: "success" },
  ],
});

async function readRun(request: APIRequestContext, runId: string): Promise<RunView> {
  return ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: RunView }).run;
}

async function start(request: APIRequestContext, workflowId: string): Promise<string> {
  // The API reads the workflows switch through a 3-second cache, so a start right after the
  // switch is turned on can be refused with WORKFLOWS_DISABLED: try until it is not.
  let response = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
  await expect
    .poll(async () => {
      if (response.status() === 403) response = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
      return response.status();
    }, { timeout: 10_000 })
    .toBe(202);
  return ((await response.json()) as { run: { id: string } }).run.id;
}

async function withWorkflows(request: APIRequestContext, definition: Record<string, unknown>, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
  } finally {
    if (workflowId) {
      const open = ((await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs: RunView[] }).runs;
      for (const run of open) if (["pending", "queued", "running", "paused", "needs-attention"].includes(run.status)) await request.post(`/api/workflows/runs/${run.id}/cancel`, { data: {} });
      await request.delete(`/api/workflows/${workflowId}`);
    }
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

function card(page: Page, id: string): ReturnType<Page["locator"]> {
  return page.locator(`[data-testid="workflow-node"][data-node-id="${id}"]`);
}

async function select(page: Page, id: string): Promise<void> {
  await card(page, id).click();
  await expect(page.getByTestId("workflow-step-detail")).toHaveAttribute("data-node-id", id);
}

test("[TC-PDFLOW-017] a person edits, inserts before and deletes steps still ahead, each marked as theirs", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflows(request, ahead(`run-edit-${Date.now()}`), async (workflowId) => {
    const runId = await start(request, workflowId);
    await expect.poll(async () => (await readRun(request, runId)).steps.find((step) => step.nodeId === "ask")?.status, { timeout: 20_000 }).toBe("waiting");
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "running");

    // The step the run waits on has started: nothing to change there.
    await select(page, "ask");
    await expect(page.getByTestId("workflow-step-actions")).toHaveCount(0);

    // A step ahead offers every change, under the graph it was picked in: it has no line to open.
    await pickStepAhead(page, "note");
    const actions = page.getByTestId("workflow-run-ahead").getByTestId("workflow-step-actions");
    await expect(page.getByTestId("workflow-step-actions")).toHaveCount(1);
    await expect(actions.getByRole("button")).toHaveCount(4);
    const box = await page.evaluate(() => {
      const rect = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect;
      const buttons = [...document.querySelectorAll('[data-testid="workflow-step-actions"] button')].map((button) => button.getBoundingClientRect().toJSON() as DOMRect);
      return { side: rect('[data-testid="workflow-run-side"]'), actions: rect('[data-testid="workflow-step-actions"]'), buttons, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
    });
    expect(box.actions.width).toBeGreaterThan(200);
    expect(box.actions.left).toBeGreaterThanOrEqual(box.side.left);
    expect(box.actions.right).toBeLessThanOrEqual(box.side.right + 0.5);
    for (const button of box.buttons) {
      expect(button.height).toBeGreaterThanOrEqual(28);
      expect(button.right).toBeLessThanOrEqual(box.side.right + 0.5);
    }
    expect(box.scroll).toBeLessThanOrEqual(box.client);

    // Edit in the editor's own sheet; it says the change is this run's only.
    await page.getByTestId("workflow-step-edit").click();
    const sheet = page.getByTestId("workflow-node-panel");
    await expect(sheet.getByTestId("workflow-node-panel-notice")).toBeVisible();
    const ms = sheet.locator('[data-testid="workflow-field"][data-field="ms"] input');
    await ms.fill("2000");
    await ms.blur();
    await sheet.getByTestId("workflow-node-panel-apply").click();
    await expect(sheet).toBeHidden();
    await expect(card(page, "note")).toHaveAttribute("data-changed", "true");
    await expect(card(page, "note").getByTestId("workflow-node-changed")).toBeVisible();

    // A manual step before it, then the last step taken out — the delete asks first.
    await pickStepAhead(page, "note");
    await page.getByTestId("workflow-step-insert-before").click();
    await expect(page.getByTestId("workflow-node")).toHaveCount(5);
    await expect(card(page, "approval")).toHaveAttribute("data-changed", "true");
    await pickStepAhead(page, "tail");
    await page.getByTestId("workflow-step-delete").click();
    await page.getByTestId("workflow-step-delete-confirm-confirm").click();
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    await expect(card(page, "tail")).toHaveCount(0);

    // The timeline names each change as a person's, by name; never the value typed.
    const changes = page.getByTestId("workflow-timeline-change");
    await expect(changes).toHaveCount(3);
    await expect(changes.nth(0)).toHaveAttribute("data-action", "update");
    await expect(changes.nth(1)).toHaveAttribute("data-action", "insert");
    await expect(changes.nth(2)).toHaveAttribute("data-action", "delete");
    await expect(changes.nth(0)).not.toContainText("2000");
    const definition = ((await (await request.get(`/api/workflows/${workflowId}/versions/1`)).json()) as { definition: { nodes: Array<{ id: string; config: { ms?: number } }> } }).definition;
    expect(definition.nodes.find((node) => node.id === "note")?.config.ms).toBe(1_000);

    // A request naming a revision the run has left is refused, with the one it is at.
    const now = await readRun(request, runId);
    const stale = await request.post(`/api/workflows/runs/${runId}/edits`, { data: { revision: now.revision - 1, action: "delete", nodeId: "note" } });
    expect(stale.status()).toBe(409);
    expect(((await stale.json()) as { error: { code: string; details: { revision: number } } }).error).toMatchObject({ code: "RUN_REVISION_CHANGED", details: { revision: now.revision } });

    await page.screenshot({ path: test.info().outputPath("run-edit-desktop.png") });

    // Pause and resume from the header, then the run goes through the manual step.
    await page.getByTestId("workflow-run-pause").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "paused");
    await expect(page.getByTestId("workflow-run-paused")).toBeVisible();
    await page.getByTestId("workflow-run-resume").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "running");
    await page.locator('[data-testid="workflow-run-approvals"] [data-testid="workflow-approval"]').getByRole("button", { name: "Ship it" }).click();
    await expect.poll(async () => (await readRun(request, runId)).steps.find((step) => step.nodeId === "approval")?.status, { timeout: 20_000 }).toBe("waiting");
    await page.locator('[data-testid="workflow-run-approvals"] [data-testid="workflow-approval"]').getByRole("button", { name: "Done" }).click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "succeeded", { timeout: 20_000 });
    const done = await readRun(request, runId);
    expect(done.steps.map((step) => step.nodeId).sort()).toEqual(["approval", "ask", "note", "start"]);
    expect(done.changes.map((change) => change.action)).toEqual(["update", "insert", "delete", "pause", "resume"]);
  });
});

test("[TC-PDFLOW-017] a failure that ended a run is skipped from its screen, after asking", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const failing = {
    schema: "pdmux.workflow/v1",
    name: `run-skip-${Date.now()}`,
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: pos(0) },
      { id: "bad", type: "condition", config: { left: "not a number", op: "gt", right: "1" }, position: pos(110) },
      { id: "after", type: "delay", config: { ms: 1_000 }, position: pos(220) },
    ],
    edges: [
      { id: "e1", from: "start", to: "bad", when: "success" },
      { id: "e2", from: "bad", to: "after", when: "success" },
    ],
  };
  await withWorkflows(request, failing, async (workflowId) => {
    const runId = await start(request, workflowId);
    await expect.poll(async () => (await readRun(request, runId)).status, { timeout: 20_000 }).toBe("failed");
    await ready(page, `/workflows/runs/${runId}`);
    await select(page, "bad");
    await expect(page.getByTestId("workflow-step-retry")).toBeVisible();
    await page.getByTestId("workflow-step-skip").click();
    await expect(page.getByTestId("workflow-step-skip-confirm")).toBeVisible();
    await page.getByTestId("workflow-step-skip-confirm-confirm").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "succeeded", { timeout: 20_000 });
    await expect(page.locator('[data-testid="workflow-timeline-change"][data-action="skip"]')).toBeVisible();
    await expect(card(page, "bad")).toHaveAttribute("data-status", "skipped");
  });
});
