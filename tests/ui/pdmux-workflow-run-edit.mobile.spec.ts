import { devices, type APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";

/**
 * Changing a run from a phone: at the narrowest width the product supports (320px) and in
 * Korean, the longest of the catalogues, a step still ahead offers its changes as buttons a
 * finger can hit, none clipped or covered, the editor's sheet fits the screen with its apply
 * button in reach, and the changes are marked on the graph and in the timeline.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }] }, position: { x: 0, y: 110 } },
    { id: "note", type: "delay", name: "Wait a moment", config: { ms: 1_000 }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "note", when: "ship" },
  ],
});

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number; hit: boolean };

async function boxes(page: import("@playwright/test").Page, selector: string): Promise<Box[]> {
  return page.evaluate((query) => [...document.querySelectorAll(query)].map((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, hit: hit !== null && element.contains(hit) };
  }), selector);
}

async function readRun(request: APIRequestContext, runId: string): Promise<{ status: string; steps: Array<{ nodeId: string; status: string }> }> {
  return ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string; steps: Array<{ nodeId: string; status: string }> } }).run;
}

test("[TC-PDFLOW-017] on a 320px phone in Korean, a step ahead is changed with every control in reach and marked as a person's", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-edit-phone-${Date.now()}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    // The API reads the workflows switch through a 3-second cache: retry a start it refuses.
    let started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
    await expect
      .poll(async () => {
        if (started.status() === 403) started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    runId = ((await started.json()) as { run: { id: string } }).run.id;
    await expect.poll(async () => (await readRun(request, runId)).steps.find((step) => step.nodeId === "ask")?.status, { timeout: 20_000 }).toBe("waiting");

    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
    await mockAppearance(page, null);
    await ready(page, `/workflows/runs/${runId}`);
    await page.locator('[data-testid="workflow-node"][data-node-id="note"]').click();
    await expect(page.getByTestId("workflow-step-detail")).toHaveAttribute("data-node-id", "note");
    const actions = page.getByTestId("workflow-step-actions");
    await actions.scrollIntoViewIfNeeded();
    await expect(actions.getByRole("button")).toHaveCount(4);
    await expect(page.getByTestId("workflow-step-edit")).toHaveText("수정");

    // Every button is on screen, finger-sized, wholly inside the 320px width and the one a tap reaches.
    const buttons = await boxes(page, '[data-testid="workflow-step-actions"] button');
    for (const button of buttons) {
      expect(button.left).toBeGreaterThanOrEqual(0);
      expect(button.right).toBeLessThanOrEqual(320);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.hit).toBe(true);
    }
    const header = await boxes(page, '[data-testid="workflow-run-pause"], [data-testid="workflow-run-cancel"]');
    expect(header).toHaveLength(2);
    for (const button of header) expect(button.right).toBeLessThanOrEqual(320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: test.info().outputPath("run-edit-phone-actions.png") });

    // The editor's sheet fills the phone, and its apply button is on screen and reachable.
    await page.getByTestId("workflow-step-edit").click();
    const sheet = page.getByTestId("workflow-node-panel");
    await expect(sheet.getByTestId("workflow-node-panel-notice")).toBeVisible();
    const [panel] = await boxes(page, '[data-testid="workflow-node-panel"]');
    expect(panel?.width).toBeLessThanOrEqual(320);
    const ms = sheet.locator('[data-testid="workflow-field"][data-field="ms"] input');
    await ms.fill("3000");
    await ms.blur();
    const [apply] = await boxes(page, '[data-testid="workflow-node-panel-apply"]');
    expect(apply?.bottom).toBeLessThanOrEqual(640);
    expect(apply?.right).toBeLessThanOrEqual(320);
    expect(apply?.hit).toBe(true);
    await page.screenshot({ path: test.info().outputPath("run-edit-phone-sheet.png") });
    await sheet.getByTestId("workflow-node-panel-apply").click();
    await expect(sheet).toBeHidden();

    // Marked on the card and in the timeline, in Korean.
    const mark = page.locator('[data-testid="workflow-node"][data-node-id="note"] [data-testid="workflow-node-changed"]');
    await expect(mark).toContainText("바꿈");
    const change = page.getByTestId("workflow-timeline-change");
    await expect(change).toHaveCount(1);
    await expect(change).toContainText("바꿨습니다");
    await change.scrollIntoViewIfNeeded();
    const [line] = await boxes(page, '[data-testid="workflow-timeline-change"]');
    expect(line?.right).toBeLessThanOrEqual(320);
    expect(line?.width).toBeGreaterThan(200);
    // The sentence is read whole, wrapped rather than cut off at this width.
    const text = await page.getByTestId("workflow-timeline-change-text").evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth, height: element.getBoundingClientRect().height }));
    expect(text.scroll).toBeLessThanOrEqual(text.client);
    expect(text.height).toBeGreaterThan(20);
    await page.screenshot({ path: test.info().outputPath("run-edit-phone-marked.png") });
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
