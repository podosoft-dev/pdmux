import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openApprovalInbox } from "../helpers/attention";
import { answerJson, fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { openStepLine } from "../helpers/workflow-step";

/**
 * An approval's answer that grants a permission to the run's session, as a person meets it:
 * the card says in words what an answer grants and to which session, the run's record says
 * what was granted, and the editor edits what each answer grants (docs/WORKFLOWS.md "Grants").
 *
 * ⚠ MOCKED WHERE A SESSION WOULD BE NEEDED. A grant goes to a lease a run holds on a real
 * session, which this stack has no host for. The runs here are real and wait on a real
 * question; the browser's reads of the approvals and of the run carry the grants and the
 * session as the engine records them (the unit suite covers the engine). The first paint is
 * the server's and has neither, so each check waits for what the mocked read made.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** The session the run's pick would have leased, as the engine records it. */
const SESSION = { hostId: "00000000-0000-4000-8000-0000000c0de2", hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "release-shell" };
const GRANTS = ["push-main", "deploy"];

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Push the release?", options: [{ id: "ship", label: "Push it" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
    { id: "wait", type: "delay", config: { ms: 60_000 }, position: { x: -140, y: 220 } },
    { id: "held", type: "delay", config: { ms: 1_000 }, position: { x: 140, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "wait", when: "ship" },
    { id: "e3", from: "ask", to: "held", when: "hold" },
  ],
});

/** Starts a run that waits on its question, and cleans the run, the workflow and the flag up. */
async function withWaitingRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`grants-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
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
    await body(runId);
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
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

/** The inbox's read of the approvals, with the run's "ship" answer granting and its session named. */
async function grantingInbox(page: Page, runId: string): Promise<void> {
  await page.route((url) => url.pathname === "/api/workflows/approvals", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await answerJson<{ approvals: Array<{ runId: string; options: Array<Record<string, unknown>>; grantsTo?: unknown }> }>(response);
    for (const approval of body.approvals) {
      if (approval.runId !== runId) continue;
      approval.options = approval.options.map((option) => (option.id === "ship" ? { ...option, grants: GRANTS } : option));
      approval.grantsTo = SESSION;
    }
    await route.fulfill({ response, json: body });
  });
}

async function expectGrantingCard(page: Page, runId: string, width: number): Promise<void> {
  await grantingInbox(page, runId);
  await openApprovalInbox(page, width);
  const panel = page.getByTestId("workflow-inbox-panel");
  const card = panel.locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
  await expect(card).toBeVisible();
  const ship = card.locator('[data-testid="workflow-approval-option"][data-option="ship"]');
  const hold = card.locator('[data-testid="workflow-approval-option"][data-option="hold"]');
  await expect(ship).toHaveAttribute("data-grants", GRANTS.join(","));
  await expect(hold).not.toHaveAttribute("data-grants", /./);
  // One sentence, for the answer that grants: what, and to which session on which host.
  const sentence = card.getByTestId("workflow-approval-grants");
  await expect(sentence).toHaveCount(1);
  await expect(sentence).toHaveAttribute("data-option", "ship");
  for (const word of [...GRANTS, SESSION.sessionName, SESSION.hostLabel]) await expect(sentence).toContainText(word);
  expect(await sentence.innerText()).not.toMatch(/[{}]/);
  // The answer's button points at its sentence, so a screen reader reads both.
  const described = await ship.getAttribute("aria-describedby");
  expect(described).toBeTruthy();
  expect(await sentence.getAttribute("id")).toBe(described);

  await page.screenshot({ path: test.info().outputPath(`card-${width}.png`) });
  const box = { card: await rect(card), sentence: await rect(sentence), ship: await rect(ship) };
  expect(box.sentence.width).toBeGreaterThan(0);
  expect(box.sentence.left).toBeGreaterThanOrEqual(box.card.left - 0.5);
  expect(box.sentence.right).toBeLessThanOrEqual(box.card.right + 0.5);
  expect(box.sentence.top).toBeGreaterThanOrEqual(box.ship.bottom - 0.5);
  const seen = await whole(sentence);
  expect(seen.cutX, "the sentence is cut on the right").toBe(false);
  expect(seen.covered, "something is drawn over the sentence").toBe(false);
  if (width < 600) expect(box.ship.height, "the answer is not a fingertip target").toBeGreaterThanOrEqual(44);
}

test("[TC-PDWEB-185] the approval card says in words what an answer grants and to which session", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, (runId) => expectGrantingCard(page, runId, 1440));
});

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...pixel } = devices["Pixel 7"];

test.describe("on a phone", () => {
  test.use(pixel);

  test("[TC-PDWEB-185] the sentence fits the card and the answer stays a 44px target", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withWaitingRun(request, (runId) => expectGrantingCard(page, runId, 412));
  });
});

test("[TC-PDWEB-186] the run's timeline and step say which permission was granted, to which session", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, async (runId) => {
    // The run's reads after the answer carry what a granting answer records on its step.
    await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await fetchRoute(route);
      const body = await runInAnswer<{ run: { steps: Array<{ nodeId: string; decision: unknown; output: Record<string, unknown> | null }> } }>(route, response);
      if (!body) return;
      for (const step of body.run.steps) {
        if (step.nodeId === "ask" && step.decision) step.output = { ...(step.output ?? {}), granted: { names: GRANTS, session: SESSION } };
      }
      await route.fulfill({ response, json: body });
    });
    await ready(page, `/workflows/runs/${runId}`);
    await expect(page.getByTestId("workflow-timeline-granted")).toHaveCount(0);
    await page.locator('[data-testid="workflow-approval-option"][data-option="ship"]').first().click();
    const line = page.getByTestId("workflow-timeline-granted");
    await expect(line).toHaveCount(1, { timeout: 15_000 });
    await expect(line).toHaveAttribute("data-node-id", "ask");
    for (const word of [...GRANTS, SESSION.sessionName, SESSION.hostLabel]) await expect(line).toContainText(word);
    expect(await line.innerText()).not.toMatch(/[{}]|[A-Z]{2,}_[A-Z]/);

    await line.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("timeline-1440.png") });
    const timeline = await rect(page.getByTestId("workflow-timeline"));
    const box = await rect(line);
    expect(box.height).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThanOrEqual(timeline.left - 0.5);
    expect(box.right).toBeLessThanOrEqual(timeline.right + 0.5);
    const seen = await whole(line);
    expect(seen.cutX || seen.cutY, "the sentence is cut").toBe(false);

    // The step's own detail says the same.
    await openStepLine(page, "ask");
    await expect(page.getByTestId("workflow-step-granted")).toContainText(SESSION.sessionName);
  });
});

/** Open the sheet of the one node of `type`. */
async function openNode(page: Page, type: string): Promise<void> {
  await page.locator(`[data-testid="workflow-node"][data-node-type="${type}"]`).click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
}

test("[TC-PDWEB-187] the editor's approval form edits what each answer grants, and says what is wrong", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const created = await request.post("/api/workflows", {
    data: {
      definition: {
        schema: "pdmux.workflow/v1",
        name: `grants-editor-${Date.now().toString(36)}`,
        inputs: [],
        nodes: [
          { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
          { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 110 } },
          { id: "ask", type: "approval", config: { title: "Push?", options: [{ id: "ship", label: "Push it", grants: ["push-main"] }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 220 } },
        ],
        edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "ask", when: "success" }],
      },
    },
  });
  // A person signed in may write a grant; a key may not (the unit suite covers the refusal).
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await ready(page, `/workflows/${id}`);
    await openNode(page, "approval");
    const ship = page.locator('[data-testid="workflow-option-grants"][data-option="ship"]');
    const hold = page.locator('[data-testid="workflow-option-grants"][data-option="hold"]');
    await expect(ship).toHaveValue("push-main");
    await expect(hold).toHaveValue("");
    // An answer grants something, so the form asks which session gets it.
    await expect(page.locator('[data-testid="workflow-field"][data-field="session"]')).toBeVisible();

    // A name the contract refuses is said under the answers.
    await ship.fill("push-main, Bad_Name");
    await ship.press("Tab");
    await expect(ship).toHaveValue("push-main, bad_name");
    const options = page.locator('[data-testid="workflow-field"][data-field="options"]');
    await expect(options).toHaveAttribute("data-invalid", "true");
    await expect(options.getByTestId("workflow-field-problem")).toHaveCount(1);
    expect(await options.getByTestId("workflow-field-problem").innerText()).not.toMatch(/[A-Z]{2,}_[A-Z]/);

    await page.screenshot({ path: test.info().outputPath("editor-1440.png") });
    const panel = await rect(page.getByTestId("workflow-node-panel-body"));
    for (const input of [ship, hold]) {
      const box = await rect(input);
      expect(box.width, "a grants box has no width").toBeGreaterThan(80);
      expect(box.left).toBeGreaterThanOrEqual(panel.left - 0.5);
      expect(box.right).toBeLessThanOrEqual(panel.right + 0.5);
    }

    // Taking every grant away takes the session question with it.
    await ship.fill("");
    await ship.press("Tab");
    await expect(options).toHaveAttribute("data-invalid", "false");
    await expect(page.locator('[data-testid="workflow-field"][data-field="session"]')).toHaveCount(0);

    // And a grant typed in is saved with the answer.
    await hold.fill("deploy");
    await hold.press("Tab");
    await page.getByTestId("workflow-node-panel-apply").click();
    await page.getByTestId("workflow-save").click();
    await expect
      .poll(async () => {
        const saved = ((await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } }).workflow;
        return saved.definition.nodes.find((node) => node.id === "ask")?.config.options;
      }, { timeout: 10_000 })
      .toEqual([{ id: "ship", label: "Push it" }, { id: "hold", label: "Hold", grants: ["deploy"] }]);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});
