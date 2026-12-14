import { type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute } from "../helpers/pdmux-route";

/**
 * A `session.check` in the browser: the editor's rule list (a box per field the rule's kind
 * reads, the parser's problems on the rule they name, the step to count from chosen from the
 * steps before it) and the run page's one sentence per rule.
 *
 * The run's check step is put into the run's answer in the browser: a real one needs a host
 * whose CLI ran tools, which the e2e stack does not have. The test waits for the sentences the
 * substituted answer brings before it measures anything (the server-drawn first page does not
 * carry it).
 *
 * ⚠ THE RUN NEVER REACHES A SESSION. A false condition stands before the pick, so no session on
 * the stack's hosts is leased and nothing is typed into one; the steps after it are there for the
 * check's `since` and session to name.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found.
 */

type Rect = { left: number; right: number; width: number };

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "gate", type: "condition", name: "Never", config: { left: "a", op: "eq", right: "b" }, position: { x: 0, y: 55 } },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 110 } },
    { id: "ask", type: "agent.prompt", name: "Ask for the fix", config: { session: "pick", text: "Fix the failing test" }, position: { x: 0, y: 220 } },
    {
      id: "check",
      type: "session.check",
      name: "Check the work",
      config: {
        session: "pick",
        since: "ask",
        rules: [
          { id: "tests", kind: "ran", tool: "Bash", command: "^bun (run )?test", afterLastChange: true },
          { id: "no-push", kind: "didNot", tool: "Bash", command: "\\bgit\\s+push\\b" },
          { id: "branch", kind: "git", test: "branch", pattern: "^fix/" },
          { id: "clean", kind: "git", test: "clean" },
        ],
      },
      position: { x: 0, y: 330 },
    },
  ],
  edges: [
    { id: "e0", from: "start", to: "gate", when: "success" },
    { id: "e1", from: "gate", to: "pick", when: "true" },
    { id: "e2", from: "pick", to: "ask", when: "success" },
    { id: "e3", from: "ask", to: "check", when: "success" },
  ],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`check-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rectOf(locator: Locator): Promise<Rect> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, width: box.width };
  });
}

/** The panel body does not scroll sideways, and every rule row sits inside it. */
async function rulesFit(page: Page, width: number): Promise<void> {
  const body = page.getByTestId("workflow-node-panel-body");
  expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth), `the panel scrolls sideways at ${width}px`).toBeLessThanOrEqual(0);
  const outer = await rectOf(body);
  for (const row of await page.getByTestId("workflow-check-rule").all()) {
    const box = await rectOf(row);
    expect(box.width, `a rule row is squeezed at ${width}px`).toBeGreaterThan(200);
    expect(box.right, `a rule row runs past the panel at ${width}px`).toBeLessThanOrEqual(outer.right + 0.5);
  }
}

test("[TC-PDWEB-214] the check's rules are edited per kind and said as one sentence each on the run page", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(150_000);
  await withWorkflow(request, async (workflowId) => {
    // The editor.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await ready(page, `/workflows/${workflowId}`);
      await page.locator('[data-testid="workflow-node"][data-node-type="session.check"]').click();
      await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
      const rules = page.getByTestId("workflow-check-rule");
      await expect(rules).toHaveCount(4);
      // A rule draws the boxes its kind reads, and no other.
      const ran = rules.nth(0);
      await expect(ran.getByTestId("workflow-check-rule-command")).toHaveValue("^bun (run )?test");
      await expect(ran.getByTestId("workflow-check-rule-afterLastChange")).toBeVisible();
      await expect(rules.nth(1).getByTestId("workflow-check-rule-atLeast")).toHaveCount(0);
      await expect(rules.nth(2).getByTestId("workflow-check-rule-pattern")).toHaveValue("^fix/");
      await expect(rules.nth(3).getByTestId("workflow-check-rule-pattern")).toHaveCount(0);
      // The step to count from is named, not typed.
      await expect(page.getByTestId("workflow-field-since")).toHaveText("Ask for the fix");
      await page.screenshot({ path: test.info().outputPath(`check-editor-${width}.png`), fullPage: true });
      await rulesFit(page, width);
    }

    // A pattern the host could not bound is said on the rule's own box.
    const command = page.getByTestId("workflow-check-rule").nth(0).getByTestId("workflow-check-rule-command");
    await command.fill("(?=x)test");
    await expect(page.getByTestId("workflow-check-rule").nth(0).getByTestId("workflow-check-rule-problem")).toContainText("lookahead");
    await command.fill("^bun test");
    await expect(page.getByTestId("workflow-check-rule").nth(0).getByTestId("workflow-check-rule-problem")).toHaveCount(0);

    // A rule that changes kind keeps only what the new kind reads.
    await page.getByTestId("workflow-check-rule-add").click();
    const added = page.getByTestId("workflow-check-rule").nth(4);
    await expect(added).toHaveAttribute("data-rule-id", "rule5");
    await added.getByTestId("workflow-check-rule-kind").click();
    await page.getByRole("option", { name: "Git state", exact: true }).click();
    await expect(added).toHaveAttribute("data-kind", "git");
    await expect(added.getByTestId("workflow-check-rule-tool")).toHaveCount(0);
    await added.getByTestId("workflow-check-rule-test").click();
    await page.getByRole("option", { name: "Commits ahead of a base", exact: true }).click();
    // `ahead` needs a base and a bound: both are said until filled.
    await expect(added.getByTestId("workflow-check-rule-problem").first()).toBeVisible();
    await added.getByTestId("workflow-check-rule-base").fill("origin/main");
    await added.getByTestId("workflow-check-rule-min").fill("1");
    await expect(added.getByTestId("workflow-check-rule-problem")).toHaveCount(0);
    await added.getByTestId("workflow-check-rule-remove").click();
    await expect(page.getByTestId("workflow-check-rule")).toHaveCount(4);

    // The run page: a run is started, and its check step is put into the run's answer.
    const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
    expect(started.status(), await started.text()).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await page.route((url) => url.pathname === `/api/workflows/runs/${runId}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await fetchRoute(route);
      const body = (await response.json()) as { run: { steps: Array<Record<string, unknown>> } };
      const first = body.run.steps[0]!;
      body.run.steps = [
        ...body.run.steps.filter((step) => step.nodeId !== "check"),
        {
          ...first,
          id: "check-step",
          nodeId: "check",
          nodeType: "session.check",
          status: "succeeded",
          branch: "fail",
          code: null,
          message: null,
          output: {
            branch: "fail",
            passed: 2,
            verdicts: [
              { id: "tests", passed: false, reason: "not-after-change", count: 3 },
              { id: "no-push", passed: true, reason: "not-called", count: 0 },
              { id: "branch", passed: false, reason: "branch-differs" },
              { id: "clean", passed: true, reason: "clean", count: 0 },
            ],
          },
        },
      ];
      await route.fulfill({ response, json: body });
    });
    try {
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
        await ready(page, `/workflows/runs/${runId}`);
        const entry = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="check"]');
        await expect(entry).toBeVisible();
        await entry.click();
        const lines = page.getByTestId("workflow-check-verdict");
        await expect(lines).toHaveCount(4);
        await expect(lines.nth(0)).toHaveAttribute("data-passed", "false");
        await expect(lines.nth(0)).toContainText("Bash: matching calls succeeded, but none after the last file change.");
        await expect(lines.nth(1)).toContainText("Bash: no matching call.");
        await expect(lines.nth(2)).toContainText("The branch name does not match.");
        await expect(lines.nth(3)).toContainText("No uncommitted changes.");
        // The raw verdicts are not repeated as JSON under the sentences.
        await expect(page.getByTestId("workflow-step-output")).not.toContainText("not-after-change");
        await page.screenshot({ path: test.info().outputPath(`check-run-${width}.png`), fullPage: true });
        const list = await rectOf(page.getByTestId("workflow-check-verdicts"));
        const detail = await rectOf(page.getByTestId("workflow-step-detail"));
        expect(list.right, `the sentences run past the step at ${width}px`).toBeLessThanOrEqual(detail.right + 0.5);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      }
    } finally {
      await page.unroute((url) => url.pathname === `/api/workflows/runs/${runId}`);
    }
  });
});
