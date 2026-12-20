import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openApprovalInbox } from "../helpers/attention";
import { answerJson, fetchRoute } from "../helpers/pdmux-route";
import { openStepLine } from "../helpers/workflow-step";

/**
 * An approval's time limit and reminders, as a person meets them (docs/WORKFLOWS.md "Time limit
 * and reminders"): the card and the inbox say quietly until when an answer is awaited and how
 * many reminders went out, the run's record says it reminded and ran out of time, and the
 * editor's approval form sets both and says what is wrong under each field.
 *
 * ⚠ THE RECORD TEST WAITS IN REAL TIME, ABOUT TWO MINUTES. The shortest a reminder may be set is
 * one minute and the time limit has to come after it; nothing here moves the server's clock.
 * The card's reminder count is mocked in the inbox's read instead, so its test does not wait.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

function definition(name: string, ask: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: "pdmux.workflow/v1",
    name,
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "ask", type: "approval", config: { title: "Ship the release?", options: [{ id: "ship", label: "Ship" }, { id: "hold", label: "Hold" }], ...ask }, position: { x: 0, y: 110 } },
      { id: "shipped", type: "delay", config: { ms: 1_000 }, position: { x: -140, y: 220 } },
      { id: "late", type: "delay", config: { ms: 1_000 }, position: { x: 140, y: 220 } },
    ],
    edges: [
      { id: "e1", from: "start", to: "ask", when: "success" },
      { id: "e2", from: "ask", to: "shipped", when: "ship" },
      { id: "e3", from: "ask", to: "late", when: "timeout" },
    ],
  };
}

/** Starts a run that waits on its question, and cleans the run, the workflow and the flag up. */
async function withWaitingRun(request: APIRequestContext, ask: Record<string, unknown>, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`approval-time-${Date.now().toString(36)}`, ask) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect.poll(async () => (await stepOf(request, runId, "ask"))?.status, { timeout: 20_000 }).toBe("waiting");
    await body(runId);
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

type StepRead = { nodeId: string; status: string; branch: string | null; decision: unknown; output: Record<string, unknown> | null };

async function stepOf(request: APIRequestContext, runId: string, nodeId: string): Promise<StepRead | undefined> {
  const body = (await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: StepRead[] } };
  return body.run.steps.find((step) => step.nodeId === nodeId);
}

async function rect(locator: Locator): Promise<Rect> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
  });
}

/** Not cut and not covered: the element fits its own box and the point at its middle is its own. */
async function whole(locator: Locator): Promise<{ cutX: boolean; cutY: boolean; covered: boolean }> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { cutX: element.scrollWidth > element.clientWidth + 1, cutY: element.scrollHeight > element.clientHeight + 1, covered: !(hit && element.contains(hit)) };
  });
}

/** The inbox's read of the approvals, with one reminder of three sent on this run's approval. */
async function remindedInbox(page: Page, runId: string): Promise<void> {
  await page.route((url) => url.pathname === "/api/workflows/approvals", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await answerJson<{ approvals: Array<{ runId: string; reminders?: unknown }> }>(response);
    for (const approval of body.approvals) if (approval.runId === runId) approval.reminders = { sent: 1, of: 3 };
    await route.fulfill({ response, json: body });
  });
}

async function expectTimedCard(page: Page, request: APIRequestContext, runId: string, width: number): Promise<void> {
  // The real read says the approval has its own time limit, an hour from when it began waiting.
  const approvals = (await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ runId: string; timeLimit?: boolean; deadlineAt: string | null }> };
  const real = approvals.approvals.find((approval) => approval.runId === runId);
  expect(real?.timeLimit).toBe(true);
  expect(real?.deadlineAt).toBeTruthy();

  await remindedInbox(page, runId);
  await openApprovalInbox(page, width);
  const card = page.getByTestId("workflow-inbox-panel").locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
  await expect(card).toBeVisible();
  const notes = card.getByTestId("workflow-approval-time");
  // Until when it waits, then the reminders: two quiet lines, words not codes or placeholders.
  await expect(notes).toHaveCount(2, { timeout: 10_000 });
  await expect(notes.nth(0)).toContainText("Waits for an answer until");
  await expect(notes.nth(1)).toHaveText("Sent 1 of 3 reminders");
  for (const note of await notes.all()) expect(await note.innerText()).not.toMatch(/[{}]|[A-Z]{2,}_[A-Z]/);

  await page.screenshot({ path: test.info().outputPath(`card-${width}.png`) });
  const box = { card: await rect(card), first: await rect(notes.nth(0)), second: await rect(notes.nth(1)) };
  for (const line of [box.first, box.second]) {
    expect(line.width).toBeGreaterThan(0);
    expect(line.left).toBeGreaterThanOrEqual(box.card.left - 0.5);
    expect(line.right).toBeLessThanOrEqual(box.card.right + 0.5);
  }
  expect(box.second.top).toBeGreaterThanOrEqual(box.first.bottom - 0.5);
  for (const note of await notes.all()) {
    const seen = await whole(note);
    expect(seen.cutX, "a time line is cut on the right").toBe(false);
    expect(seen.covered, "something is drawn over a time line").toBe(false);
  }
  // Quiet: small muted print, not the question's colour and not a warning's.
  const look = await notes.evaluateAll((elements) => elements.map((element) => ({ color: getComputedStyle(element).color, size: getComputedStyle(element).fontSize })));
  const title = await card.getByTestId("workflow-approval-title").evaluate((element) => getComputedStyle(element).color);
  const danger = await card.evaluate((element) => {
    const probe = document.createElement("span");
    probe.className = "text-status-danger";
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  for (const { color, size } of look) {
    expect(color).not.toBe(title);
    expect(color).not.toBe(danger);
    expect(size).toBe("12px");
  }
  if (width < 600) {
    const ship = card.locator('[data-testid="workflow-approval-option"][data-option="ship"]');
    expect((await rect(ship)).height, "the answer is not a fingertip target").toBeGreaterThanOrEqual(44);
  }
}

test("[TC-PDWEB-224] the inbox's card says quietly until when it waits and how many reminders went out", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, { timeLimitMinutes: 60, remindAfterMinutes: 20, remindEveryMinutes: 15, remindTimes: 3 }, (runId) => expectTimedCard(page, request, runId, 1440));
});

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...pixel } = devices["Pixel 7"];

test.describe("on a phone", () => {
  test.use(pixel);

  test("[TC-PDWEB-224] the time lines fit the card and the answers stay 44px targets", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withWaitingRun(request, { timeLimitMinutes: 60, remindAfterMinutes: 20, remindEveryMinutes: 15, remindTimes: 3 }, (runId) => expectTimedCard(page, request, runId, 412));
  });
});

test("[TC-PDWEB-225] the run's record says it reminded and ran out of time, and the run went on without an answer", { tag: "@exclusive" }, async ({ page, request }) => {
  // One reminder after a minute, the time limit after two: real time, on the server's own clock.
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, { timeLimitMinutes: 2, remindAfterMinutes: 1 }, async (runId) => {
    await expect.poll(async () => (await stepOf(request, runId, "ask"))?.output?.reminders, { timeout: 100_000, intervals: [5_000] }).toMatchObject({ sent: 1, of: 1 });
    await expect.poll(async () => (await stepOf(request, runId, "ask"))?.branch, { timeout: 100_000, intervals: [5_000] }).toBe("timeout");
    const ask = await stepOf(request, runId, "ask");
    expect(ask).toMatchObject({ status: "succeeded", decision: null });
    expect(ask?.output?.timedOut).toBe(true);
    expect(ask?.output?.decision).toBeUndefined();
    await expect.poll(async () => (await stepOf(request, runId, "late"))?.status, { timeout: 20_000 }).toBe("succeeded");
    expect(await stepOf(request, runId, "shipped")).toBeUndefined();
    // Too late to answer: refused with the code, in words on the page.
    const approvals = (await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ runId: string }> };
    expect(approvals.approvals.some((approval) => approval.runId === runId)).toBe(false);

    await ready(page, `/workflows/runs/${runId}`);
    const reminded = page.getByTestId("workflow-timeline-reminded");
    const timedOut = page.getByTestId("workflow-timeline-timed-out");
    await expect(reminded).toHaveText("Sent 1 of 1 reminders");
    await expect(timedOut).toHaveText("Nobody answered within the time limit, so no answer was chosen.");
    for (const line of [reminded, timedOut]) {
      await expect(line).toHaveAttribute("data-node-id", "ask");
      expect(await line.innerText()).not.toMatch(/[{}]|[A-Z]{2,}_[A-Z]/);
    }

    await timedOut.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("timeline-1440.png") });
    const timeline = await rect(page.getByTestId("workflow-timeline"));
    for (const line of [reminded, timedOut]) {
      const box = await rect(line);
      expect(box.height).toBeGreaterThan(0);
      expect(box.left).toBeGreaterThanOrEqual(timeline.left - 0.5);
      expect(box.right).toBeLessThanOrEqual(timeline.right + 0.5);
      const seen = await whole(line);
      expect(seen.cutX || seen.cutY, "the sentence is cut").toBe(false);
    }

    // The step's own detail says the same.
    await openStepLine(page, "ask");
    await expect(page.getByTestId("workflow-step-reminded")).toHaveText("Sent 1 of 1 reminders");
    await expect(page.getByTestId("workflow-step-timed-out")).toBeVisible();
  });
});

/** Open the sheet of the one node of `type`. */
async function openNode(page: Page, type: string): Promise<void> {
  await page.locator(`[data-testid="workflow-node"][data-node-type="${type}"]`).click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
}

test("[TC-PDWEB-226] the editor's approval form sets a time limit and reminders, and says what is wrong under each", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const created = await request.post("/api/workflows", { data: { definition: definition(`approval-time-editor-${Date.now().toString(36)}`, { timeLimitMinutes: 30 }) } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await ready(page, `/workflows/${id}`);
    await openNode(page, "approval");
    const field = (name: string): Locator => page.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
    const input = (name: string): Locator => field(name).getByTestId("workflow-field-input");
    await expect(input("timeLimitMinutes")).toHaveValue("30");
    for (const name of ["remindAfterMinutes", "remindEveryMinutes", "remindTimes"]) await expect(input(name)).toHaveValue("");
    // What an empty box means stands under it; what happens when the time is over stands behind its circled i.
    await expect(field("timeLimitMinutes").getByTestId("workflow-field-hint")).toContainText("up to seven days");
    await field("timeLimitMinutes").getByTestId("info-hint").click();
    await expect(page.getByTestId("info-hint-content")).toContainText("without an answer");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("info-hint-content")).toHaveCount(0);

    // A reminder that would come after the wait ends is said under its own field.
    await input("remindAfterMinutes").fill("45");
    await expect(field("remindAfterMinutes")).toHaveAttribute("data-invalid", "true");
    await expect(field("remindAfterMinutes").getByTestId("workflow-field-problem")).toHaveText("The first reminder would go out after the approval stops waiting.");
    // More than one reminder without the minutes between them.
    await input("remindAfterMinutes").fill("10");
    await input("remindTimes").fill("3");
    await expect(field("remindEveryMinutes")).toHaveAttribute("data-invalid", "true");
    await expect(field("remindAfterMinutes")).toHaveAttribute("data-invalid", "false");
    for (const problem of await page.getByTestId("workflow-field-problem").all()) expect(await problem.innerText()).not.toMatch(/[A-Z]{2,}_[A-Z]/);

    await page.screenshot({ path: test.info().outputPath("editor-1440.png") });
    const panel = await rect(page.getByTestId("workflow-node-panel-body"));
    for (const name of ["timeLimitMinutes", "remindAfterMinutes", "remindEveryMinutes", "remindTimes"]) {
      const box = await rect(input(name));
      expect(box.width, `${name} has no width`).toBeGreaterThan(80);
      expect(box.left).toBeGreaterThanOrEqual(panel.left - 0.5);
      expect(box.right).toBeLessThanOrEqual(panel.right + 0.5);
    }

    await input("remindEveryMinutes").fill("5");
    await expect(field("remindEveryMinutes")).toHaveAttribute("data-invalid", "false");
    await page.getByTestId("workflow-node-panel-apply").click();
    // The edge for running out of time is named in words on the graph.
    await expect(page.getByText("When time runs out")).toBeVisible();
    await page.getByTestId("workflow-save").click();
    await expect
      .poll(async () => {
        const saved = ((await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } }).workflow;
        const config = saved.definition.nodes.find((node) => node.id === "ask")?.config ?? {};
        return [config.timeLimitMinutes, config.remindAfterMinutes, config.remindEveryMinutes, config.remindTimes];
      }, { timeout: 10_000 })
      .toEqual([30, 10, 5, 3]);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});
