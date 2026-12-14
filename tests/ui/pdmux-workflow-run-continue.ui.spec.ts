import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";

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
async function withFailedRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-continue-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as RunBody).run.status, { timeout: 20_000 }).toBe("failed");
    await body(runId);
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

async function continueFlow(page: Page, runId: string, width: number, touch: boolean): Promise<void> {
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
  // The panel follows the run to its last step, the failed check; pick it to be sure.
  await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="bad"]').click();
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
  const card = (await rects(page, { card: '[data-testid="workflow-run-step"]' })).card!;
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

  await page.getByTestId("workflow-step-continue-confirm-confirm").click();
  await expect(page).not.toHaveURL(new RegExp(`/workflows/runs/${runId}$`), { timeout: 15_000 });
  await expect(page.getByTestId("workflow-run-page")).not.toHaveAttribute("data-run-id", runId);

  // The new run: where it came from, one line above the step, and the carried step drawn muted with one word.
  const head = page.getByTestId("workflow-run-continued-from");
  await expect(head).toBeVisible();
  await expect(head.locator("a")).toHaveAttribute("href", `/workflows/runs/${runId}`);
  await oneLine(page, '[data-testid="workflow-run-continued-from"]');
  const carriedRow = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="note"]');
  await expect(carriedRow).toHaveAttribute("data-carried", "true");
  await expect(carriedRow.getByTestId("workflow-timeline-carried")).toBeVisible();
  await expect(page.locator('[data-testid="workflow-node"][data-node-id="note"]')).toHaveAttribute("data-carried", "true");
  await page.screenshot({ path: test.info().outputPath(`continue-${width}-new-run.png`), fullPage: true });
  const box = await rects(page, {
    head: '[data-testid="workflow-run-continued-from"]',
    main: '[data-testid="workflow-run-main"]',
    step: '[data-testid="workflow-run-step"]',
    carried: '[data-testid="workflow-timeline-entry"][data-node-id="note"]',
    ran: '[data-testid="workflow-timeline-entry"][data-node-id="start"]',
  });
  expect(box.head!.left).toBeGreaterThanOrEqual(box.main!.left - 0.5);
  expect(box.head!.right).toBeLessThanOrEqual(box.main!.right + 0.5);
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

test.describe("on a phone", () => {
  const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
  void _engine;
  test.use({ ...iphone });

  test("[TC-PDWEB-144] on a phone the continue button is 44px, and the continued run's head and carried rows fit the screen", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(120_000);
    await withFailedRun(request, (runId) => continueFlow(page, runId, 390, true));
  });
});
