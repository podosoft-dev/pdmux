import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";

/**
 * A phone finishes what a run asks for without leaving its dashboard behind: from `/`, the
 * header's inbox answers a question, the status tab answers another, and a run's graph is
 * read-only and fitted — while the four bottom tabs stay on screen and nothing covers them.
 *
 * The answer's toast lands above the tabs, not over them, and the status tab's count is on
 * the list tab from the first paint.
 *
 * A real phone's shape: iPhone 13's user agent and touch, at the narrowest width the shell
 * supports (320px) and in Korean, the longest of the catalogues. The engine stays the
 * project's (Chromium); the device's own browser type is not taken.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

// Home, terminals, workflows (switched on here) and hosts (2026-12 redesign).
const TABS = ["home", "terminal", "workflows", "hosts"] as const;

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }] }, position: { x: 0, y: 110 } },
    { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
  ],
});

async function startWaiting(request: APIRequestContext, workflowId: string): Promise<string> {
  // The API reads the workflows switch through a 3-second cache, so a start right after the
  // switch is turned on can be refused with WORKFLOWS_DISABLED: try until it is not.
  let response = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
  await expect
    .poll(async () => {
      if (response.status() === 403) response = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
      return response.status();
    }, { timeout: 10_000 })
    .toBe(202);
  const runId = ((await response.json()) as { run: { id: string } }).run.id;
  await expect.poll(async () => {
    const run = ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string }> } }).run;
    return run.steps.find((step) => step.nodeId === "ask")?.status;
  }, { timeout: 20_000 }).toBe("waiting");
  return runId;
}

async function finished(request: APIRequestContext, runId: string): Promise<void> {
  await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 }).toBe("succeeded");
}

/** The four tabs: on screen, full width between them, and each the element a tap at its centre reaches. */
async function expectTabsClear(page: Page): Promise<{ top: number }> {
  const tabs = await page.evaluate((ids) => ids.map((id) => {
    const element = document.querySelector(`[data-testid="shell-tab-${id}"]`);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { x: box.x, y: box.y, width: box.width, height: box.height, clear: hit !== null && element.contains(hit), bottom: box.bottom, viewport: innerHeight };
  }), [...TABS]);
  for (const tab of tabs) {
    expect(tab).not.toBeNull();
    expect(tab!.width).toBeGreaterThanOrEqual(70);
    expect(tab!.height).toBeGreaterThanOrEqual(44);
    expect(tab!.bottom).toBeLessThanOrEqual(tab!.viewport + 1);
    expect(tab!.clear).toBe(true);
  }
  return { top: Math.min(...tabs.map((tab) => tab!.y)) };
}

test("[TC-PDFLOW-016] on a phone, approvals are answered from the inbox and the status tab with the four bottom tabs clear", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`phone-${Date.now()}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
    await mockAppearance(page, null);

    // From home: its header carries the inbox, and the inbox the question.
    const first = await startWaiting(request, workflowId);
    await ready(page, "/");
    await expectTabsClear(page);
    const inbox = page.getByTestId("phone-home-head").getByTestId("workflow-inbox");
    await expect(inbox).toBeVisible();
    await inbox.tap();
    const panel = page.getByTestId("workflow-inbox-panel");
    const card = panel.locator(`[data-testid="workflow-approval"][data-run-id="${first}"]`);
    await expect(card).toBeVisible();
    const { top } = await expectTabsClear(page);
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.y + box.height).toBeLessThanOrEqual(top);
    const option = card.locator('[data-option="ship"]');
    expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await option.tap();
    // The toast that says so sits above the bar. Sonner keeps its offset from the screen edge,
    // which on a phone is the bar: measured 570-624 over a bar at 591, and no tab answered a tap.
    const toast = page.locator("[data-sonner-toast]").first();
    await expect(toast).toBeVisible();
    await expect.poll(async () => {
      const [shown, bar] = await Promise.all([toast.boundingBox(), page.getByTestId("shell-tabs").boundingBox()]);
      return shown && bar ? Math.round(bar.y - (shown.y + shown.height)) : null;
    }).toBeGreaterThanOrEqual(0);
    await expectTabsClear(page);
    await finished(request, first);

    // The status tab: the run, where it is, and its question — answered there.
    const second = await startWaiting(request, workflowId);

    // The status tab's count is read with the page. With the board's own reads refused, it is
    // still on the list tab — before, it came only once the board had read every run.
    const boardReads = "**/api/workflows/runs?status=*";
    await page.route(boardReads, (route) => route.abort());
    await ready(page, "/workflows");
    await expect(page.getByTestId("workflows-tab-list")).toHaveAttribute("data-state", "active");
    await expect(page.getByTestId("workflows-active-count")).toHaveText(/^[1-9]\d*$/);
    await page.unroute(boardReads);

    await ready(page, "/workflows?tab=status");
    await expect(page.getByTestId("workflows-tab-status")).toHaveAttribute("data-state", "active");
    await expect(page.getByTestId("workflows-tab-status")).toContainText("현황");
    const board = page.locator(`[data-testid="workflow-board-card"][data-run-id="${second}"]`);
    await expect(board).toBeVisible();
    await expect(board.getByTestId("workflow-board-step")).toContainText("승인 요청");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await expectTabsClear(page);
    const answer = board.locator('[data-testid="workflow-approval-option"][data-option="ship"]');
    await answer.scrollIntoViewIfNeeded();
    await expectTabsClear(page);
    await answer.tap();
    await finished(request, second);

    // The run's own screen: the whole graph fitted inside its frame, and nothing on it moves.
    await ready(page, `/workflows/runs/${second}`);
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "succeeded");
    await expect(page.getByTestId("workflow-node")).toHaveCount(3);
    await page.waitForFunction(() => document.querySelector(".svelte-flow__viewport")?.getAttribute("style")?.includes("scale"));
    const fit = await page.evaluate(() => {
      const frame = document.querySelector('[data-testid="workflow-run-canvas"]')!.getBoundingClientRect();
      const nodes = [...document.querySelectorAll('[data-testid="workflow-node"]')].map((node) => node.getBoundingClientRect());
      return {
        frame: { width: frame.width, height: frame.height },
        inside: nodes.every((node) => node.left >= frame.left && node.right <= frame.right && node.top >= frame.top && node.bottom <= frame.bottom),
        draggable: document.querySelectorAll(".svelte-flow__node.draggable").length,
        scroll: document.documentElement.scrollWidth,
      };
    });
    expect(fit.frame.width).toBeGreaterThan(250);
    expect(fit.frame.height).toBeGreaterThan(250);
    expect(fit.inside).toBe(true);
    expect(fit.draggable).toBe(0);
    expect(fit.scroll).toBeLessThanOrEqual(320);
    await expectTabsClear(page);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
