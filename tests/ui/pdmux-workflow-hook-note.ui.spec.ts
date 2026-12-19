import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { text } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { openStepLine } from "../helpers/workflow-step";

/**
 * A run step that began on a host whose hooks were behind shows one quiet line under the step
 * (docs/AUTOMATION.md section 2.2): what the missing hooks report, what the step falls back on,
 * the command to run on the host and a link to the host's page.
 *
 * The run is real and waits on its question. After the answer, the run's read carries the pick
 * and the `agent.wait` step the engine records on a host that reported two events missing: each
 * is the real `ask` step's record with the fields the engine sets (`hookNote` as the API's
 * StepView carries it).
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test
 * turns it on and puts back what it found.
 */

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];

const HOST = "00000000-0000-4000-8000-0000000c0de2";
const NOTE = { program: "claude", state: "partial", found: 9, expected: 11, missing: ["StopFailure", "Interrupt"], fallbacks: [{ code: "boxBack", seconds: 3 }, { code: "idleNotice", seconds: 60 }], hostId: HOST };
const STEPS: Record<string, { nodeType: string; branch: string; output: Record<string, unknown>; hookNote: unknown }> = {
  pick: { nodeType: "session.pick", branch: "success", output: { hostId: HOST, hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "fix-session", leaseId: "lease-1" }, hookNote: null },
  wait: { nodeType: "agent.wait", branch: "idle", output: { state: "idle", ask: null, ended: null, humanInputAt: null }, hookNote: NOTE },
};

const EN =
  "Claude on this host has 9 of 11 hooks. Missing: the hooks that report failed turns, interruptions. A declined plan ends about 3 s after the input box returns. A turn that fails on a service error ends at Claude's idle notice, about 60 s later, and reads as a normal end.";

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", config: { title: "Start the fix?", options: [{ id: "ship", label: "Start" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" }, position: { x: 0, y: 220 } },
    { id: "wait", type: "agent.wait", config: {}, position: { x: 0, y: 330 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "pick", when: "ship" },
    { id: "e3", from: "pick", to: "wait", when: "success" },
  ],
});

/** Starts a run that waits on its question, and cleans the run, the workflow and the flag up. */
async function withWaitingRun(page: Page, request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`hook-note-${Date.now().toString(36)}`) } });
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
    // Nobody reads the run while it is deleted: an open page reads again when a workflow changes, and gets a 404.
    await page.goto("about:blank").catch(() => undefined);
    try {
      if (runId) {
        await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
        // The answered run goes on by itself, and a workflow with an open run cannot be deleted.
        await expect
          .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run?: { status: string } }).run?.status ?? "gone", { timeout: 20_000 })
          .toMatch(/^(?:succeeded|failed|cancelled|gone)$/);
      }
    } finally {
      if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
      await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
    }
  }
}

/** After the answer, the run's reads carry the pick and the noted wait the engine would have recorded. */
async function notedRun(page: Page, runId: string): Promise<void> {
  await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await runInAnswer<{ run: { steps: Array<Record<string, unknown>> } }>(route, response);
    if (!body) return;
    const ask = body.run.steps.find((step) => step.nodeId === "ask");
    if (ask?.decision) {
      const kept = body.run.steps.filter((step) => !(String(step.nodeId) in STEPS));
      const made = Object.entries(STEPS).map(([nodeId, step]) => ({ ...ask, id: `mock-${nodeId}`, nodeId, nodeType: step.nodeType, status: "succeeded", branch: step.branch, output: step.output, hookNote: step.hookNote, decision: null, waitingFor: null }));
      body.run.steps = [...kept, ...made];
    }
    await route.fulfill({ response, json: body });
  });
}

/** Opens the wait step's detail and returns its note. */
async function openWait(page: Page, runId: string, answer: boolean): Promise<Locator> {
  await ready(page, `/workflows/runs/${runId}`);
  if (answer) await page.locator('[data-testid="workflow-approval-option"][data-option="ship"]').first().click();
  const entry = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="wait"]');
  await expect(entry).toBeVisible({ timeout: 15_000 });
  await openStepLine(page, "wait");
  const note = page.getByTestId("workflow-step-hook-note");
  await expect(note).toBeVisible();
  return note;
}

/** Fits the screen, is not cut, and every part of it has the note's own muted colour: no danger colour and no badge. */
async function expectQuiet(note: Locator, width: number): Promise<void> {
  const seen = await note.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const colour = getComputedStyle(element).color;
    const others = [...element.querySelectorAll("*")].filter((child) => getComputedStyle(child).color !== colour).map((child) => child.outerHTML.slice(0, 80));
    return { right: box.right, height: box.height, cut: element.scrollWidth > element.clientWidth + 1, others, badges: element.querySelectorAll('[data-slot="badge"]').length, muted: element.classList.contains("text-muted-foreground") };
  });
  expect(seen.height).toBeGreaterThan(0);
  expect(seen.right, "the note runs past the screen").toBeLessThanOrEqual(width + 0.5);
  expect(seen.cut, "the note is cut").toBe(false);
  expect(seen).toMatchObject({ others: [], badges: 0, muted: true });
}

async function shoot(page: Page, note: Locator, name: string): Promise<void> {
  await note.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(name) });
}

function expectPlainKorean(said: string): void {
  expect(said).toContain(text("ko", "workflows.runView.hookNote.events.endFailed"));
  expect(said).toContain(text("ko", "workflows.runView.hookNote.events.interrupt"));
  // No event names, codes, placeholders or a middle dot in Korean prose.
  expect(said).not.toMatch(/StopFailure|Interrupt\b|boxBack|idleNotice|[{}]|·|CLI|API/);
}

test("[TC-PDWEB-355] a step on a host with hooks behind shows one quiet line with the command and the host's page", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockAppearance(page, null);
  await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
  await withWaitingRun(page, request, async (runId) => {
    await notedRun(page, runId);
    const note = await openWait(page, runId, true);
    expectPlainKorean(await note.locator("p").first().innerText());
    await expect(page.getByTestId("workflow-step-hook-command")).toHaveCount(0);
    await expect(page.getByTestId("workflow-step-hook-host")).toHaveAttribute("href", `/hosts/${HOST}#host-hooks`);
    await expectQuiet(note, 1440);
    await shoot(page, note, "hook-note-1440-ko-light.png");
    await page.emulateMedia({ colorScheme: "dark" });
    await expectQuiet(note, 1440);
    await shoot(page, note, "hook-note-1440-ko-dark.png");
  });
});

test.describe("on a phone", () => {
  test.use({ ...iphone, viewport: { width: 390, height: 844 } });

  test("[TC-PDWEB-355] the line fits at 390 and 320 in both languages, and its link is a fingertip target", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(150_000);
    await mockAppearance(page, null);
    const url = baseURL ?? "http://localhost:5001";
    await page.context().addCookies([{ name: "locale", value: "en", url }]);
    await withWaitingRun(page, request, async (runId) => {
      await notedRun(page, runId);
      let note = await openWait(page, runId, true);
      await expect(note.locator("p").first()).toHaveText(EN);
      const link = await page.getByTestId("workflow-step-hook-host").boundingBox();
      expect(link?.height ?? 0, "the host link is not a fingertip target").toBeGreaterThanOrEqual(44);
      await expectQuiet(note, 390);
      await shoot(page, note, "hook-note-390-en-light.png");

      await page.context().addCookies([{ name: "locale", value: "ko", url }]);
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
        await page.setViewportSize(size);
        for (const scheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          note = await openWait(page, runId, false);
          expectPlainKorean(await note.locator("p").first().innerText());
          await expectQuiet(note, size.width);
          await shoot(page, note, `hook-note-${size.width}-ko-${scheme}.png`);
        }
      }
    });
  });
});
