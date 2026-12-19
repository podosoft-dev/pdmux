import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openStepLine } from "../helpers/workflow-step";

/**
 * A run's screen: the graph marks each reached node with its status in words and its time,
 * the step it waits on is answered from the card on the page, and the page follows the run
 * live — from the fleet stream's `workflows.changed`, not a reload. The same question is in
 * the header's inbox and on the status tab, and a run can be cancelled.
 *
 * The workflow touches no host: a manual start, a question, and what each answer leads to.
 * The session buttons need a real session and are measured on a lab host (the unit suite
 * covers which cell and which window they open).
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found.
 */

type RunView = { id: string; status: string; steps: Array<{ nodeId: string; status: string }> };

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    {
      id: "ask",
      type: "approval",
      config: { title: "Ship the build?", message: "Answer from the run screen.", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] },
      position: { x: 0, y: 110 },
    },
    { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: -140, y: 220 } },
    { id: "held", type: "delay", config: { ms: 1_000 }, position: { x: 140, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
    { id: "e3", from: "ask", to: "held", when: "hold" },
  ],
});

async function run(request: APIRequestContext, workflowId: string): Promise<string> {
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

async function readRun(request: APIRequestContext, runId: string): Promise<RunView> {
  return ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: RunView }).run;
}

async function waitingAt(request: APIRequestContext, runId: string, nodeId: string): Promise<void> {
  await expect.poll(async () => (await readRun(request, runId)).steps.find((step) => step.nodeId === nodeId)?.status, { timeout: 20_000 }).toBe("waiting");
}

async function node(page: Page, id: string): Promise<{ status: string | null; elapsed: string | null; height: number }> {
  return page.locator(`[data-testid="workflow-node"][data-node-id="${id}"]`).evaluate((element) => ({
    status: element.getAttribute("data-status"),
    elapsed: element.querySelector('[data-testid="workflow-node-elapsed"]')?.textContent ?? null,
    height: element.getBoundingClientRect().height,
  }));
}

test("[TC-PDFLOW-015] a run's screen shows each node's step and time, answers its approval, follows it live and cancels it", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-view-${Date.now()}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;

    const first = await run(request, workflowId);
    await waitingAt(request, first, "ask");
    await ready(page, `/workflows/runs/${first}`);
    const screen = page.getByTestId("workflow-run-page");
    await expect(screen).toHaveAttribute("data-status", "running");

    // Every reached node says its status in words and its time; the unreached ones say nothing.
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    expect(await node(page, "start")).toMatchObject({ status: "succeeded" });
    const asking = await node(page, "ask");
    expect(asking.status).toBe("waiting");
    expect(asking.elapsed).toMatch(/^\d+s$/);
    expect(asking.height).toBeGreaterThan(40);
    await expect(page.locator('[data-testid="workflow-node"][data-node-id="ask"] [data-testid="workflow-step-status"]')).toHaveText("Waiting");
    expect((await node(page, "wait")).status).toBeNull();
    // An approval's branch reads as its option's label, not its id.
    await expect(page.locator('[data-testid="workflow-edge-label"]')).toHaveText(["Ship it", "Hold"]);

    // The questions and the timeline lead; the graph is a 320px card beside them.
    const layout = await page.evaluate(() => {
      const box = (id: string): DOMRect => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
      return { main: box("workflow-run-main").toJSON() as DOMRect, canvas: box("workflow-run-canvas").toJSON() as DOMRect, side: box("workflow-run-side").toJSON() as DOMRect, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
    });
    expect(layout.main.width).toBeGreaterThan(400);
    expect(Math.round(layout.side.width)).toBe(320);
    expect(layout.canvas.height).toBeGreaterThanOrEqual(300);
    expect(layout.side.left).toBeGreaterThanOrEqual(layout.main.right);
    expect(layout.scroll).toBeLessThanOrEqual(layout.client);

    // The step the run is on leads the page without a press: its question, in the card that answers it. Its line says what it waits for.
    await expect(page.locator(`[data-testid="workflow-run-approvals"] [data-testid="workflow-approval"][data-run-id="${first}"]`)).toBeVisible();
    await expect(page.getByTestId("workflow-step-detail")).toHaveCount(0);
    await openStepLine(page, "ask");
    await expect(page.getByTestId("workflow-step-waiting")).toHaveText("Waiting for an answer");
    await expect(page.getByTestId("workflow-timeline-entry")).toHaveCount(2);

    // The same question is in the inbox. Since the 2026-12 redesign the inbox is on the terminal
    // page's toolbar (and home lists the question), not on the run's page: look in another tab,
    // so this page stays open for the live check below.
    const other = await page.context().newPage();
    await ready(other, "/terminals");
    const inbox = other.getByTestId("workflow-inbox");
    await expect.poll(async () => Number(await inbox.getAttribute("data-count"))).toBeGreaterThanOrEqual(1);
    await inbox.click();
    await expect(other.locator(`[data-testid="workflow-inbox-panel"] [data-testid="workflow-approval"][data-run-id="${first}"]`)).toBeVisible();
    await other.close();

    // Live: answered elsewhere (here, over the API), the open page follows without a reload.
    const marker = await page.evaluate(() => ((window as Window & { __runMarker?: number }).__runMarker = Math.random()));
    const approval = ((await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ stepId: string; runId: string }> }).approvals.find((item) => item.runId === first);
    expect(approval).toBeDefined();
    expect((await request.post(`/api/workflows/approvals/${approval!.stepId}`, { data: { option: "ship" } })).ok()).toBe(true);
    await expect(page.locator('[data-testid="workflow-node"][data-node-id="ask"]')).toHaveAttribute("data-status", "succeeded", { timeout: 15_000 });
    await expect(screen).toHaveAttribute("data-status", "succeeded", { timeout: 20_000 });
    expect(await page.evaluate(() => (window as Window & { __runMarker?: number }).__runMarker)).toBe(marker);
    expect((await node(page, "wait")).status).toBe("succeeded");
    expect((await node(page, "held")).status).toBeNull();
    await expect(page.getByTestId("workflow-run-cancel")).toHaveCount(0);

    // The card on the page answers too, and the run takes the branch it names.
    const second = await run(request, workflowId);
    await waitingAt(request, second, "ask");
    await ready(page, `/workflows/runs/${second}`);
    const card = page.locator('[data-testid="workflow-run-approvals"] [data-testid="workflow-approval"]');
    await expect(card.getByTestId("workflow-approval-title")).toHaveText("Ship the build?");
    await card.locator('[data-option="hold"]').click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "succeeded", { timeout: 20_000 });
    expect((await node(page, "held")).status).toBe("succeeded");
    expect((await node(page, "wait")).status).toBeNull();
    // The answered step says who answered; a person on this page answers as themselves, with no key.
    await page.locator('[data-testid="workflow-node"][data-node-id="ask"]').click();
    const decision = page.getByTestId("workflow-step-decision");
    await expect(decision).toHaveAttribute("data-via", "person");
    // The answer reads as its option's label, as everywhere else an answer is shown, not its id.
    await expect(decision).toHaveText(/^Answered “Hold” by .+$/);
    await expect(decision).not.toContainText("key");

    // The status tab lists a run in progress with the step it is on, answerable there.
    const third = await run(request, workflowId);
    await waitingAt(request, third, "ask");
    await ready(page, "/workflows?tab=status");
    const board = page.locator(`[data-testid="workflow-board-card"][data-run-id="${third}"]`);
    await expect(board).toBeVisible();
    await expect(board.getByTestId("workflow-board-step")).toHaveAttribute("data-node-id", "ask");
    await expect(board.getByTestId("workflow-approval")).toBeVisible();

    // Cancelling asks first, then stops the run.
    await board.getByTestId("workflow-board-open").click();
    await expect(page).toHaveURL(new RegExp(`/workflows/runs/${third}$`));
    await page.getByTestId("workflow-run-cancel").click();
    await page.getByTestId("workflow-run-cancel-confirm-confirm").click();
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });
    await expect(page.getByTestId("workflow-run-approvals")).toHaveCount(0);
    expect((await readRun(request, third)).status).toBe("cancelled");

    // The editor's runs tab links each run to its screen.
    await ready(page, `/workflows/${workflowId}?tab=runs`);
    await expect(page.locator(`[data-testid="workflow-run-link"][data-run-id="${third}"]`)).toBeVisible();
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
