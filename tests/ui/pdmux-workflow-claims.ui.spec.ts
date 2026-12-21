import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { text } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute, runInAnswer } from "../helpers/pdmux-route";
import { expectLabelsClear } from "../helpers/workflow-labels";
import { openStepLine } from "../helpers/workflow-step";

/**
 * The claim steps as a person meets them (docs/WORKFLOWS.md "Claims"): the editor's palette
 * has them in a group of their own and their form says what is wrong under the repository, the
 * graph names their two branches in words, and the run's record says what a step claimed,
 * released and overlaps as sentences, not as the step's JSON.
 *
 * ⚠ MOCKED WHERE A SESSION WOULD BE NEEDED. A claim step works on a session a run leases, and
 * this stack has no host for one. The runs here are real and wait on a real question; after the
 * answer, the browser's read of the run carries the claim steps as the engine records them (the
 * unit suite covers the engine). The first paint is the server's and has none, so each check
 * waits for what the mocked read made.
 *
 * ⚠ EXCLUSIVE where a run starts: that needs the server-wide `workflowsEnabled` flag on. Each
 * such test turns it on and puts back what it found.
 */

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const nodes = (): Array<Record<string, unknown>> => [
  { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
  { id: "ask", type: "approval", config: { title: "Start the fix?", options: [{ id: "ship", label: "Start" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
  { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 220 } },
  { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "PD-7", paths: ["src/**"], stage: "review" }, position: { x: 0, y: 330 } },
  { id: "look", type: "claim.check", config: {}, position: { x: -140, y: 440 } },
  { id: "drop", type: "claim.release", config: {}, position: { x: 140, y: 440 } },
];

const edges = (): Array<Record<string, unknown>> => [
  { id: "e1", from: "start", to: "ask", when: "success" },
  { id: "e2", from: "ask", to: "pick", when: "ship" },
  { id: "e3", from: "pick", to: "claim", when: "success" },
  { id: "e4", from: "claim", to: "look", when: "clear" },
  { id: "e5", from: "claim", to: "drop", when: "overlap" },
];

const definition = (name: string, more: Array<Record<string, unknown>> = []): Record<string, unknown> => ({ schema: "pdmux.workflow/v1", name, inputs: [], nodes: nodes(), edges: [...edges(), ...more] });

/** The run's pick, and the claim steps after it, as the engine records them. */
/** The longest issue key a claim takes, one word: nothing in it lets a line break. */
const LONG_KEY = `PD-${"7".repeat(61)}`;
const overlap = (n: number): Record<string, unknown> => ({ claimId: `c${n}`, repo: "acme/app", issue: n === 1 ? "PD-3" : n === 3 ? LONG_KEY : null, branch: null, stage: "plan", session: `w${n}`, host: "build-2", pairs: [{ mine: "src/**", theirs: "src/lib/**" }], truncated: false });
const OUTPUTS: Record<string, { nodeType: string; branch: string; output: Record<string, unknown> }> = {
  pick: { nodeType: "session.pick", branch: "success", output: { hostId: "00000000-0000-4000-8000-0000000c0de2", hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "release-shell", leaseId: "lease-1" } },
  claim: {
    nodeType: "claim.set",
    branch: "overlap",
    output: { claimId: "c0", repo: "acme/app", issue: "PD-7", branch: null, paths: ["src/**"], stage: "review", created: true, changed: true, adopted: false, overlaps: [overlap(1), overlap(2), overlap(3)], overlapCount: 3 },
  },
  drop: { nodeType: "claim.release", branch: "success", output: { released: [{ claimId: "c0", repo: "acme/app" }], kept: 0 } },
};

/** Starts a run that waits on its question, and cleans the run, the workflow and the flag up. */
async function withWaitingRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`claims-${Date.now().toString(36)}`) } });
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

/** After the answer, the run's reads carry the pick and the claim steps the engine would have recorded. */
async function claimingRun(page: Page, runId: string): Promise<void> {
  await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await fetchRoute(route);
    const body = await runInAnswer<{ run: { steps: Array<Record<string, unknown>> } }>(route, response);
    if (!body) return;
    const ask = body.run.steps.find((step) => step.nodeId === "ask");
    if (ask?.decision) {
      const kept = body.run.steps.filter((step) => !(String(step.nodeId) in OUTPUTS));
      const made = Object.entries(OUTPUTS).map(([nodeId, step], index) => ({ ...ask, id: `mock-${nodeId}`, nodeId, nodeType: step.nodeType, status: "succeeded", branch: step.branch, output: step.output, decision: null, waitingFor: null, deadlineAt: null, code: null, message: null, attempt: 1, createdAt: new Date(Date.parse(String(ask.createdAt)) + (index + 1) * 1_000).toISOString() }));
      body.run.steps = [...kept, ...made];
    }
    await route.fulfill({ response, json: body });
  });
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

/** Answers on the run's page, then waits for the read the answer brings back. */
async function answerAndRead(page: Page, runId: string): Promise<Locator> {
  await claimingRun(page, runId);
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.getByTestId("workflow-timeline-claim")).toHaveCount(0);
  await page.locator('[data-testid="workflow-approval-option"][data-option="ship"]').first().click();
  const lines = page.getByTestId("workflow-timeline-claim");
  await expect(lines.first()).toBeVisible({ timeout: 15_000 });
  return lines;
}

async function expectLinesFit(page: Page, lines: Locator, name: string): Promise<void> {
  await lines.last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(name) });
  const timeline = await rect(page.getByTestId("workflow-timeline"));
  for (const line of await lines.all()) {
    const box = await rect(line);
    expect(box.height).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThanOrEqual(timeline.left - 0.5);
    expect(box.right).toBeLessThanOrEqual(timeline.right + 0.5);
    const seen = await whole(line);
    expect(seen.cutX || seen.cutY, "a sentence is cut").toBe(false);
    // Sentences, not the step's JSON, its codes or a placeholder left unfilled.
    expect(await line.innerText()).not.toMatch(/[{}[\]"]|[A-Z]{2,}_[A-Z]/);
  }
}

/** Open the sheet of the one node of `type`. */
async function openNode(page: Page, type: string): Promise<void> {
  await page.locator(`[data-testid="workflow-node"][data-node-type="${type}"]`).click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
}

test("[TC-PDWEB-244] the editor has the claim steps in their own group, names their branches, and says what is wrong with a repository", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Check, then release: tidied, the overlap branch goes around the check, on the right, and
  // runs across at the height of the straight branch's label.
  const created = await request.post("/api/workflows", { data: { definition: definition(`claims-editor-${Date.now().toString(36)}`, [{ id: "e6", from: "look", to: "drop", when: "success" }]) } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await ready(page, `/workflows/${id}`);
    // The two branches of a claim step, in words on the graph. An editable graph draws each
    // label as the button that changes the branch (`workflow-edge-label` is the read-only one).
    const branch = (when: string): Locator => page.locator(`[data-testid="workflow-edge"][data-source="claim"][data-when="${when}"] [data-testid="workflow-edge-condition"]`);
    await expect(branch("overlap")).toHaveText("When it overlaps");
    await expect(branch("clear")).toHaveText("When nothing overlaps");
    // Tidied, the straight branch's label moves beside its line, clear of the one that steps out.
    await page.getByTestId("workflow-tidy").click();
    const group = (when: string): Locator => page.locator(`[data-testid="workflow-edge"][data-source="claim"][data-when="${when}"]`);
    await expect(group("clear")).toHaveAttribute("data-route", "straight");
    await expect(group("overlap")).toHaveAttribute("data-route", "detour");
    // Tidy fits the viewport on the next frame. Wait for the zoom to settle before
    // taking the picture, then read both labels in one frame at the same scale.
    await page.locator(".svelte-flow__viewport").evaluate(async (viewport) => {
      let last = "";
      let stable = 0;
      while (stable < 3) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const transform = getComputedStyle(viewport).transform;
        stable = transform === last ? stable + 1 : 0;
        last = transform;
      }
    });
    await page.screenshot({ path: test.info().outputPath("tidied-1440.png") });
    const { clear, overlap } = await group("clear").or(group("overlap")).evaluateAll((labels) => {
      if (labels.length !== 2) throw new Error(`Expected two claim branches, got ${labels.length}`);
      const read = (when: string): Rect => {
        const label = labels.find((node) => node.getAttribute("data-when") === when);
        if (!label) throw new Error(`Missing claim branch: ${when}`);
        const { left, top, right, bottom, width, height } = label.getBoundingClientRect();
        return { left, top, right, bottom, width, height };
      };
      return { clear: read("clear"), overlap: read("overlap") };
    });
    const apart = clear.right + 4 <= overlap.left || overlap.right + 4 <= clear.left || clear.bottom + 4 <= overlap.top || overlap.bottom + 4 <= clear.top;
    expect(apart, `the branch labels cover each other: ${JSON.stringify({ clear, overlap })}`).toBe(true);

    // The palette: three steps under one heading, after the issue steps.
    await page.getByTestId("workflow-add-node").click();
    const menu = page.getByTestId("workflow-add-node-menu");
    const items = menu.locator('[data-testid="workflow-palette-item"][data-node-type^="claim."]');
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText("Claim work");
    await expect(menu.getByText("Claims", { exact: true })).toBeVisible();
    const order = await menu.getByTestId("workflow-palette-item").evaluateAll((elements) => elements.map((element) => element.getAttribute("data-node-type") ?? ""));
    expect(order.findIndex((type) => type.startsWith("claim."))).toBeGreaterThan(order.map((type) => type.startsWith("issue.")).lastIndexOf(true));
    await page.keyboard.press("Escape");

    await openNode(page, "claim.set");
    const field = (name: string): Locator => page.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
    const input = (name: string): Locator => field(name).getByTestId("workflow-field-input");
    for (const name of ["session", "repo", "issue", "branch", "paths", "stage"]) await expect(field(name)).toBeVisible();
    await expect(input("repo")).toHaveValue("acme/app");
    await expect(input("paths")).toHaveValue("src/**");
    // Fifty patterns of the longest length: the list scrolls inside its field, the form stays a form.
    await input("paths").fill(Array.from({ length: 50 }, (_, n) => `p${n}/${"segment/".repeat(36)}x`).join("\n"));
    expect((await rect(input("paths"))).height, "the list field grows with its text").toBeLessThanOrEqual(241);
    await input("paths").fill("src/**");
    await expect(field("stage").getByTestId("workflow-field-select")).toHaveText("Reviewing");
    await expect(field("paths").getByTestId("workflow-field-hint")).toContainText("the whole repository");

    // An address that carries a token is refused, in words, under the repository.
    await input("repo").fill("https://x-access-token:abc@github.com/acme/app");
    await expect(field("repo")).toHaveAttribute("data-invalid", "true");
    const problem = field("repo").getByTestId("workflow-field-problem");
    await expect(problem).toContainText("without a password or token");
    expect(await problem.innerText()).not.toMatch(/[A-Z]{2,}_[A-Z]/);

    await page.screenshot({ path: test.info().outputPath("editor-1440.png") });
    const panel = await rect(page.getByTestId("workflow-node-panel-body"));
    for (const name of ["repo", "issue", "branch", "paths"]) {
      const box = await rect(input(name));
      expect(box.width, `${name} has no width`).toBeGreaterThan(80);
      expect(box.left).toBeGreaterThanOrEqual(panel.left - 0.5);
      expect(box.right).toBeLessThanOrEqual(panel.right + 0.5);
    }

    await input("repo").fill("acme/web");
    await expect(field("repo")).toHaveAttribute("data-invalid", "false");
    await page.getByTestId("workflow-node-panel-apply").click();
    await page.getByTestId("workflow-save").click();
    await expect
      .poll(async () => {
        const saved = ((await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } }).workflow;
        return saved.definition.nodes.find((node) => node.id === "claim")?.config;
      }, { timeout: 10_000 })
      .toEqual({ repo: "acme/web", issue: "PD-7", paths: ["src/**"], stage: "review" });
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});

/** The claims graph with a check before the release, and a failure branch to a notice: three branches from the claim. */
function threeBranches(name: string): Record<string, unknown> {
  const base = definition(name, [{ id: "e6", from: "look", to: "drop", when: "success" }, { id: "e7", from: "claim", to: "tell", when: "failure" }]);
  return { ...base, nodes: [...(base.nodes as Array<Record<string, unknown>>), { id: "tell", type: "notify", config: { title: "Claim failed" }, position: { x: 300, y: 440 } }] };
}

async function tidiedLabels(page: Page, request: APIRequestContext, where: string, locale: "en" | "ko", baseURL: string | undefined): Promise<void> {
  const created = await request.post("/api/workflows", { data: { definition: threeBranches(`claims-labels-${locale}-${Date.now().toString(36)}`) } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await page.context().addCookies([{ name: "locale", value: locale, url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await ready(page, `/workflows/${id}`);
    await page.getByTestId("workflow-tidy").click();
    const group = (when: string): Locator => page.locator(`[data-testid="workflow-edge"][data-source="claim"][data-when="${when}"]`);
    await expect(group("overlap")).toHaveAttribute("data-route", "detour");
    await expect(group("clear")).toHaveAttribute("data-route", "straight");
    await page.waitForTimeout(400);
    await page.screenshot({ path: test.info().outputPath(`labels-${where.replace(/\W+/g, "-")}.png`) });
    await expectLabelsClear(page, where);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
}

test("[TC-PDFLOW-339] tidied, the claim graph's chips and plusses are clear of each other and of every line, with a mouse, in English and Korean", async ({ page, request, baseURL }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await tidiedLabels(page, request, "1440 en", "en", baseURL);
  await tidiedLabels(page, request, "1440 ko", "ko", baseURL);
});

test.describe("on a phone, with touch", () => {
  test.use({ ...iphone, viewport: { width: 390, height: 844 } });

  test("[TC-PDFLOW-340] tidied, the claim graph's chips and plusses are clear of each other and of every line, with a finger, in English and Korean", async ({ page, request, baseURL }) => {
    test.setTimeout(90_000);
    await tidiedLabels(page, request, "390 en", "en", baseURL);
    await tidiedLabels(page, request, "390 ko", "ko", baseURL);
  });
});

test("[TC-PDWEB-245] the run's record says what a claim step claimed, released and overlaps, as sentences", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, async (runId) => {
    const lines = await answerAndRead(page, runId);
    const claim = page.locator('[data-testid="workflow-timeline-claim"][data-node-id="claim"]');
    // The claim, two of its three overlaps, and a count of the rest; then the release.
    await expect(claim).toHaveText([
      "Claimed acme/app for this session: PD-7, Reviewing.",
      "Overlaps with w1 on build-2 in acme/app: PD-3, Planning.",
      "Overlaps with w2 on build-2 in acme/app: Planning.",
      "Overlapping claims not listed here: 1.",
    ]);
    await expect(page.locator('[data-testid="workflow-timeline-claim"][data-node-id="drop"]')).toHaveText("Released the run's claim on acme/app.");
    await expectLinesFit(page, lines, "timeline-1440.png");

    // The step's own detail names every overlap, and does not list them again as JSON.
    await openStepLine(page, "claim");
    const said = page.getByTestId("workflow-step-claim");
    await expect(said).toHaveCount(4);
    await expect(said.nth(3)).toHaveText(`Overlaps with w3 on build-2 in acme/app: ${LONG_KEY}, Planning.`);
    const output = page.getByTestId("workflow-step-output");
    await expect(output).toContainText("c0");
    await expect(output).not.toContainText("build-2");
  });
});

test.describe("on a small phone, in Korean", () => {
  test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

  test("[TC-PDWEB-246] the claim sentences fit the timeline at 320px and read in plain Korean", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(90_000);
    // The browser's language does not choose the app's: the `locale` cookie does, unless the
    // account's shared appearance record names another (helpers/appearance.ts).
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await withWaitingRun(request, async (runId) => {
      const lines = await answerAndRead(page, runId);
      // The Korean words, read from the catalogue: the sentence is built from them in the app's order.
      const claimed = text("ko", "workflows.claimRun.claimed", { repo: "acme/app", details: `PD-7, ${text("ko", "workflows.values.stage.review")}` });
      await expect(page.locator('[data-testid="workflow-timeline-claim"][data-node-id="claim"]').first()).toHaveText(claimed);
      await expect(page.locator('[data-testid="workflow-timeline-claim"][data-node-id="drop"]')).toHaveText(text("ko", "workflows.claimRun.released", { repo: "acme/app" }));
      for (const line of await lines.all()) expect(await line.innerText()).not.toContain("·");
      await expectLinesFit(page, lines, "timeline-320.png");
      // The entry a person taps to read the step stays a fingertip target.
      const entry = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="claim"]');
      expect((await rect(entry)).height, "the timeline entry is not a fingertip target").toBeGreaterThanOrEqual(44);
      // The step's detail lists every overlap; the longest issue key breaks inside the screen.
      await openStepLine(page, "claim");
      const said = page.getByTestId("workflow-step-claim");
      await expect(said).toHaveCount(4);
      await said.last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath("detail-320.png") });
      for (const line of await said.all()) {
        const box = await rect(line);
        expect(box.right, `a detail line runs past the screen: ${await line.innerText()}`).toBeLessThanOrEqual(320.5);
        expect((await whole(line)).cutX, "a detail line is cut").toBe(false);
      }
    });
  });
});
