import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { expectOpenStep, openStepLine } from "../helpers/workflow-step";

/**
 * Continuing an ended run from one of its steps: a quiet button among the step's own, a
 * confirmation that says what is carried over and what runs again, then the new run's page,
 * which says where it came from and draws the carried steps muted with one word.
 *
 * Geometry, not presence: the button is one line beside its siblings (44px on touch), the
 * dialog's sentences are inside the dialog, the head line is one line above the step, and a
 * carried timeline row is as tall as any other.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** A note that waits a moment, then a condition that cannot hold: the run fails at `bad`. */
const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "note", type: "delay", name: "Wait a moment", config: { ms: 1_000 }, position: { x: 0, y: 110 } },
    { id: "bad", type: "condition", name: "Check the number", config: { left: "not a number", op: "gt", right: "1" }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "note", when: "success" },
    { id: "e2", from: "note", to: "bad", when: "success" },
  ],
});

type RunBody = { run: { id: string; status: string; continuedBy?: Array<{ id: string }> } };

/** A failed run of `definition`; cleans up every run of it, the workflow and the flag. */
async function withFailedRun(request: APIRequestContext, body: (runId: string, workflowId: string) => Promise<void>, make: (name: string) => Record<string, unknown> = definition, settle = true): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: make(`run-continue-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    if (settle) await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as RunBody).run.status, { timeout: 20_000 }).toBe("failed");
    await body(runId, workflowId);
  } finally {
    if (workflowId) {
      const runs = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs?: Array<{ id: string; status: string }> };
      for (const open of (runs.runs ?? []).filter((run) => !["succeeded", "failed", "cancelled"].includes(run.status))) await request.post(`/api/workflows/runs/${open.id}/cancel`, { data: {} });
      await request.delete(`/api/workflows/${workflowId}`);
    }
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rects(page: Page, ids: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((selectors) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(selectors)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box && (box.width > 0 || box.height > 0) ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, ids);
}

/** Every pair apart: no button drawn over another. */
function apart(boxes: Array<{ name: string; rect: Rect }>): void {
  for (const [i, one] of boxes.entries()) {
    for (const other of boxes.slice(i + 1)) {
      const clear = one.rect.right <= other.rect.left + 0.5 || other.rect.right <= one.rect.left + 0.5 || one.rect.bottom <= other.rect.top + 0.5 || other.rect.bottom <= one.rect.top + 0.5;
      expect(clear, `${one.name} overlaps ${other.name}`).toBe(true);
    }
  }
}

/** One line of text: its box no taller than its line, and nothing cut on the right unless it says so with an ellipsis. */
async function oneLine(page: Page, selector: string): Promise<void> {
  const seen = await page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);
    return { height: element.getBoundingClientRect().height, line: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 };
  });
  expect(seen.height, `${selector} wraps to a second line`).toBeLessThanOrEqual(seen.line + 2);
}

/** `slowRead`: the page's own read of the old run is held for 2.5s once the confirm is pressed, so it lands after the page moved on. */
async function continueFlow(page: Page, runId: string, width: number, touch: boolean, slowRead: (() => Promise<void>) | null = null): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  // The page of a failed run opens with the line of the step that stopped it open.
  await expectOpenStep(page, "bad");
  const button = page.getByTestId("workflow-step-continue");
  await expect(button).toBeVisible();
  await button.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`continue-${width}-step.png`) });

  // The button: an outline one among the step's own, one line, 44px under a finger, apart from its siblings, inside the card.
  const buttons = await page.getByTestId("workflow-step-actions").locator("button").evaluateAll((elements) =>
    elements.map((element) => { const r = element.getBoundingClientRect(); return { name: element.getAttribute("data-testid") ?? "", rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }; }));
  expect(buttons.map((entry) => entry.name)).toContain("workflow-step-continue");
  apart(buttons);
  const mine = buttons.find((entry) => entry.name === "workflow-step-continue")!.rect;
  if (touch) expect(mine.height, "the button is under 44px on touch").toBeGreaterThanOrEqual(44);
  else expect(mine.height, "the button is taller than one line").toBeLessThanOrEqual(36);
  const card = (await rects(page, { card: '[data-testid="workflow-timeline-open"]' })).card!;
  expect(mine.left).toBeGreaterThanOrEqual(card.left - 0.5);
  expect(mine.right).toBeLessThanOrEqual(card.right + 0.5);
  expect(await button.evaluate((element) => element.className)).not.toMatch(/bg-primary\b/);

  // The confirmation: what is carried over and what runs again, in sentences inside the dialog.
  await button.click();
  const dialog = page.getByTestId("workflow-step-continue-confirm");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("workflow-step-continue-carried")).toContainText("Wait a moment");
  await expect(page.getByTestId("workflow-step-continue-runs")).toContainText("Check the number");
  await page.screenshot({ path: test.info().outputPath(`continue-${width}-dialog.png`) });
  const inDialog = await rects(page, {
    dialog: '[data-testid="workflow-step-continue-confirm"]',
    carried: '[data-testid="workflow-step-continue-carried"]',
    runs: '[data-testid="workflow-step-continue-runs"]',
  });
  for (const key of ["carried", "runs"] as const) {
    expect(inDialog[key], `${key} has no box`).not.toBeNull();
    expect(inDialog[key]!.left).toBeGreaterThanOrEqual(inDialog.dialog!.left);
    expect(inDialog[key]!.right).toBeLessThanOrEqual(inDialog.dialog!.right);
  }
  expect(inDialog.dialog!.right).toBeLessThanOrEqual(width);
  expect(inDialog.carried!.bottom).toBeLessThanOrEqual(inDialog.runs!.top + 0.5);

  let slow = false;
  if (slowRead) {
    await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
      if (!slow || route.request().method() !== "GET") return route.fallback();
      const response = await fetchRoute(route);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      await route.fulfill({ response });
    });
    slow = true;
    // Another run of the workflow is a change the page hears about: it reads the old run again, and the held answer is that read.
    await slowRead();
    await page.waitForTimeout(500);
  }
  await page.getByTestId("workflow-step-continue-confirm-confirm").click();
  await expect(page).not.toHaveURL(new RegExp(`/workflows/runs/${runId}$`), { timeout: 15_000 });
  await expect(page.getByTestId("workflow-run-page")).not.toHaveAttribute("data-run-id", runId);
  if (slowRead) {
    // The old run's answer lands now, under the new run's address: it must not put the old run back.
    await page.waitForTimeout(4_000);
    await expect(page.getByTestId("workflow-run-page"), "the old run's late answer replaced the new run").not.toHaveAttribute("data-run-id", runId);
    await expect(page.getByTestId("workflow-run-continued-from")).toBeVisible();
  }

  // The new run: where it came from, one line above the step, and the carried step drawn muted with one word.
  const head = page.getByTestId("workflow-run-continued-from");
  await expect(head).toBeVisible();
  await expect(head.locator("a")).toHaveAttribute("href", `/workflows/runs/${runId}`);
  // The step's name is the part that must survive: on a phone the line wraps (never cut), on a wide screen it is one line.
  await expect(head).toContainText("Check the number");
  const headFit = await head.evaluate((element) => ({ cutRight: element.scrollWidth > element.clientWidth + 1, ellipsis: getComputedStyle(element).textOverflow === "ellipsis" && getComputedStyle(element).whiteSpace === "nowrap" }));
  expect(headFit.cutRight || headFit.ellipsis, "the head line cuts the step's name").toBe(false);
  if (!touch) await oneLine(page, '[data-testid="workflow-run-continued-from"]');
  // Path order: the trigger, what was carried, then what this run did.
  // The page can open before the continued step has begun, so its line is waited for; the order is read of all three.
  await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="bad"]')).toBeVisible({ timeout: 15_000 });
  const order = await page.locator('[data-testid="workflow-timeline-entry"]').evaluateAll((elements) => elements.map((element) => element.getAttribute("data-node-id")));
  expect(order.slice(0, 3), "the timeline is not in path order").toEqual(["start", "note", "bad"]);
  const carriedRow = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="note"]');
  await expect(carriedRow).toHaveAttribute("data-carried", "true");
  await expect(carriedRow.getByTestId("workflow-timeline-carried")).toBeVisible();
  await expect(page.locator('[data-testid="workflow-node"][data-node-id="note"]')).toHaveAttribute("data-carried", "true");
  await page.screenshot({ path: test.info().outputPath(`continue-${width}-new-run.png`), fullPage: true });
  const box = await rects(page, {
    head: '[data-testid="workflow-run-continued-from"]',
    main: '[data-testid="workflow-run-main"]',
    timeline: '[data-testid="workflow-run-timeline"]',
    step: '[data-testid="workflow-timeline-entry"][data-node-id="bad"]',
    carried: '[data-testid="workflow-timeline-entry"][data-node-id="note"]',
    ran: '[data-testid="workflow-timeline-entry"][data-node-id="start"]',
  });
  expect(box.head!.left).toBeGreaterThanOrEqual(box.main!.left - 0.5);
  expect(box.head!.right).toBeLessThanOrEqual(box.main!.right + 0.5);
  expect(box.head!.bottom).toBeLessThanOrEqual(box.timeline!.top);
  expect(box.head!.bottom).toBeLessThanOrEqual(box.step!.top);
  // A carried row is as tall as a row that ran: the word takes the time's place, on the same line.
  expect(Math.abs(box.carried!.height - box.ran!.height), "the carried row is taller than a row that ran").toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

  // The old run is not changed, and links to the run that continues it.
  await head.locator("a").click();
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-run-id", runId);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  await expect(page.getByTestId("workflow-run-continued-by")).toBeVisible();
  await oneLine(page, '[data-testid="workflow-run-continued-by"]');
}

test("[TC-PDWEB-143] continuing a failed run: a quiet one-line button, a dialog that says what is carried, the new run's page", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withFailedRun(request, (runId) => continueFlow(page, runId, 1440, false));
});

test("[TC-PDWEB-143] a still-running read of the old run does not put it back under the new run's address", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withFailedRun(request, (runId, workflowId) => continueFlow(page, runId, 1440, false, async () => void (await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } }))));
});

/** A pick, then a step that types into its session; the run failed at the second. */
const sessionDefinition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 110 } },
    { id: "ask", type: "agent.prompt", name: "Ask for a fix", config: { text: "Fix it" }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "ask", when: "success" },
  ],
});

const HELD = { hostId: "00000000-0000-4000-8000-0000000c0de1", hostLabel: "build-1", backend: "native", sessionKey: "native-claude-work", sessionName: "claude-work" };

/**
 * The run as a pick that took a session and a typing step that failed would leave it. The page
 * reads the run again when a workflow changes (starting another run is one such change), and the
 * read is answered with this body; the first paint is the server's, so the page changes under it.
 */
async function sessionConfirm(page: Page, request: APIRequestContext, runId: string, workflowId: string, width: number): Promise<void> {
  await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await runInAnswer<{ run: { status: string; finishedAt?: string | null; steps: Array<Record<string, unknown>> } }>(route, response);
    if (!body) return;
    const at = new Date().toISOString();
    const base = { attempt: 1, branch: "success", waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, finishedAt: at, code: null, message: null };
    const kept = body.run.steps.filter((step) => step.nodeId === "start");
    body.run.status = "failed";
    body.run.finishedAt = at;
    body.run.steps = [
      ...kept,
      { ...base, id: "mock-pick", nodeId: "pick", nodeType: "session.pick", status: "succeeded", output: HELD, hostId: HELD.hostId },
      { ...base, id: "mock-ask", nodeId: "ask", nodeType: "agent.prompt", status: "failed", branch: null, code: "SESSION_GONE", message: "The session went away", output: null, hostId: HELD.hostId },
    ];
    await route.fulfill({ response, json: body });
  });
  try {
    await ready(page, `/workflows/runs/${runId}`);
    // Another run of the workflow is a change the page hears about, and it reads this run again.
    await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
    await openStepLine(page, "ask", { timeout: 20_000 });
    await page.getByTestId("workflow-step-continue").click();
    const note = page.getByTestId("workflow-step-continue-session");
    await expect(note).toBeVisible();
    await expect(note).toContainText(HELD.sessionName);
    await expect(note).toContainText(HELD.hostLabel);
    await page.screenshot({ path: test.info().outputPath(`continue-session-${width}.png`) });
    const box = await rects(page, { dialog: '[data-testid="workflow-step-continue-confirm"]', note: '[data-testid="workflow-step-continue-session"]', runs: '[data-testid="workflow-step-continue-runs"]' });
    expect(box.note, "the session sentence has no box").not.toBeNull();
    expect(box.note!.left).toBeGreaterThanOrEqual(box.dialog!.left);
    expect(box.note!.right).toBeLessThanOrEqual(box.dialog!.right);
    expect(box.note!.bottom, "the session sentence is first, above what runs again").toBeLessThanOrEqual(box.runs!.top + 0.5);
    const cut = await note.evaluate((element) => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
    expect(cut, "the session sentence is cut").toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const buttons = await page.getByTestId("workflow-step-continue-confirm").locator("button").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    if (width < 600) for (const height of buttons) expect(height, "a dialog button is under 44px on touch").toBeGreaterThanOrEqual(44);
    await page.keyboard.press("Escape");
  } finally {
    // ⚠ The cleanup cancels and deletes this workflow, which the page hears and reads this run again. A read still in
    // the handler when the test ends throws "Response has been disposed" into this test or the next one in the worker.
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
}

test("[TC-PDWEB-143] the confirmation names the session a typing step types into", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withFailedRun(request, (runId, workflowId) => sessionConfirm(page, request, runId, workflowId, 1440), sessionDefinition, false);
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDWEB-144] on a phone the continue button is 44px, and the continued run's head and carried rows fit the screen", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(120_000);
    await withFailedRun(request, (runId) => continueFlow(page, runId, 390, true));
  });

  test("[TC-PDWEB-144] on a phone the confirmation names the session a typing step types into, in a sheet with 44px buttons", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(120_000);
    await withFailedRun(request, (runId, workflowId) => sessionConfirm(page, request, runId, workflowId, 390), sessionDefinition, false);
  });
});

/** A run id the refusal names; the link goes to it. */
const HOLDER = "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";

/**
 * The continue refused because another run works on the run's issue. ⚠ THE REFUSAL IS FAKED, shaped as the API answers it
 * (`subjectFree` in the engine: 409, `details: { subject, runId }` in the envelope, [TC-PDFLOW-653] for the real refusal): a
 * held issue needs a tracker connection this stack does not have. What is measured is where the answer lands.
 */
async function heldRefusal(page: Page, runId: string, width: number): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  await page.route(`**/api/workflows/runs/${runId}/continue`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 409, json: { success: false, error: { code: "CONTINUE_SUBJECT_HELD", message: "Another run is working on acme/app#1; continue once it has ended", statusCode: 409, path: `/workflows/runs/${runId}/continue`, timestamp: new Date().toISOString(), details: { subject: "acme/app#1", runId: HOLDER } } } })
    : route.fallback());
  await openStepLine(page, "bad", { timeout: 10_000 });
  await page.getByTestId("workflow-step-continue").click({ timeout: 10_000 });
  const confirm = page.getByTestId("workflow-step-continue-confirm-confirm");
  await confirm.click({ timeout: 10_000 });
  const failure = page.getByTestId("workflow-step-continue-confirm-failure");
  await expect(failure).toContainText("acme/app#1", { timeout: 10_000 });
  await expect(failure.getByTestId("workflow-step-continue-held-run")).toHaveAttribute("href", `/workflows/runs/${HOLDER}`);
  await page.screenshot({ path: test.info().outputPath(`continue-held-${width}.png`) });
  // The answer is next to the button that asked, never over it: neither the line nor any toast covers the confirm button.
  const boxes = await rects(page, {
    dialog: '[data-testid="workflow-step-continue-confirm"]',
    failure: '[data-testid="workflow-step-continue-confirm-failure"]',
    confirm: '[data-testid="workflow-step-continue-confirm-confirm"]',
  });
  apart([{ name: "failure", rect: boxes.failure! }, { name: "confirm", rect: boxes.confirm! }]);
  expect(boxes.failure!.left).toBeGreaterThanOrEqual(boxes.dialog!.left - 0.5);
  expect(boxes.failure!.right).toBeLessThanOrEqual(boxes.dialog!.right + 0.5);
  expect(boxes.confirm!.bottom, "the confirm button is below the screen").toBeLessThanOrEqual(page.viewportSize()!.height + 0.5);
  const toasts = await page.locator("[data-sonner-toast]").evaluateAll((elements) => elements.map((element) => {
    const r = element.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }));
  for (const toast of toasts) apart([{ name: "a toast", rect: toast }, { name: "confirm", rect: boxes.confirm! }]);
  // The words are a sentence of the catalogue, not the general error.
  await expect(failure).not.toContainText("Something went wrong");
}

for (const [width, height] of [[820, 1180], [390, 844]] as const) {
  test.describe(`touch at ${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test(`[TC-PDWEB-375] a continue refused because another run holds the issue says so in the dialog, with a link, beside the button at ${width}px`, { tag: "@exclusive" }, async ({ page, request }) => {
      test.setTimeout(120_000);
      await withFailedRun(request, (runId) => heldRefusal(page, runId, width));
    });
  });
}
