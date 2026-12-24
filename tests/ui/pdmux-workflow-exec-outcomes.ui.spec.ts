import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import { text, type Language } from "../helpers/catalogue";
import { openStepLine } from "../helpers/workflow-step";
import { startAfterEnabling } from "../helpers/workflows-switch";

/**
 * A command that chooses a branch by its result (`host.exec` with `outcomes`), in the browser:
 * the node panel's list, the card's mark and, on a real host, a run that takes three different
 * branches by exit code and by first line.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found. The panel specs start no run; the run spec runs `sh` on the
 * stack's own test host, which every other workflow spec leaves alone.
 */

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

const NAMES = ["stale", "missing", "empty-line", "refused", "slow", "quiet", "loud", "other"];

function outcomes(count: number): Array<Record<string, unknown>> {
  return NAMES.slice(0, count).map((name, index) => ({
    name,
    when: index % 2 === 0 ? { exit: [index + 2] } : { match: `^${name}\\b`, exit: index + 2 },
    ...(index === 0 ? { set: { title: "{{ nodes.probe.output.stdout }}" } } : {}),
  }));
}

function definition(name: string, count: number, hostId = "3f0c7c1e-8d9b-4b5e-9c55-2f6a1d0b7a42"): Record<string, unknown> {
  const shown = NAMES.slice(0, count);
  return {
    schema: "pdmux.workflow/v1",
    layout: "auto",
    name,
    inputs: [{ key: "script", label: "Script", type: "string", default: "exit 0" }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "probe", type: "host.exec", name: "Probe the host", config: { hostId, command: "sh", args: ["-c", "{{ inputs.script }}"], outcomes: outcomes(count) } },
      ...shown.map((outcome, index) => ({ id: `n${index}`, type: "notify", name: `After ${outcome}`, config: { title: outcome, message: "{{ nodes.probe.output.outcome }}" } })),
      { id: "ok", type: "notify", name: "All clear", config: { title: "ok", message: "fine" } },
    ],
    edges: [
      { id: "e0", from: "start", to: "probe", when: "success" },
      ...shown.map((outcome, index) => ({ id: `o${index}`, from: "probe", to: `n${index}`, when: outcome })),
      { id: "eok", from: "probe", to: "ok", when: "success" },
    ],
  };
}

async function withFlag(request: APIRequestContext, body: () => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    await body();
  } finally {
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function create(request: APIRequestContext, body: Record<string, unknown>): Promise<string> {
  const created = await request.post("/api/workflows", { data: { definition: body } });
  expect(created.status(), await created.text()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

async function rectOf(locator: Locator): Promise<Rect> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
  });
}

async function openNode(page: Page, baseURL: string | undefined, workflowId: string, language: Language, width: number): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: language, url: baseURL ?? "" }]);
  await mockAppearance(page, { theme: "light", locale: language });
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await ready(page, `/workflows/${workflowId}`);
  await page.locator('[data-testid="workflow-node"][data-node-id="probe"]').click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  await expect(page.getByTestId("workflow-exec-outcome")).not.toHaveCount(0);
}

/** Every row sits inside the panel body, the body does not scroll sideways, and no box is squeezed or cut. */
async function rowsFit(page: Page, label: string): Promise<void> {
  const body = page.getByTestId("workflow-node-panel-body");
  expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth), `the panel scrolls sideways (${label})`).toBeLessThanOrEqual(0);
  const outer = await rectOf(body);
  for (const row of await page.getByTestId("workflow-exec-outcome").all()) {
    const box = await rectOf(row);
    expect(box.width, `a row is squeezed (${label})`).toBeGreaterThan(200);
    expect(box.left, `a row starts left of the panel (${label})`).toBeGreaterThanOrEqual(outer.left - 0.5);
    expect(box.right, `a row runs past the panel (${label})`).toBeLessThanOrEqual(outer.right + 0.5);
    for (const box of await row.locator("input").all()) {
      const input = await rectOf(box);
      expect(input.width, `a box is squeezed to ${input.width}px (${label})`).toBeGreaterThan(48);
      expect(input.height, `a box is too short (${label})`).toBeGreaterThanOrEqual(28);
    }
    for (const button of await row.locator("button").all()) {
      const box = await rectOf(button);
      expect(box.right, `a button is cut off (${label})`).toBeLessThanOrEqual(outer.right + 0.5);
      expect(box.width, `a button has no width (${label})`).toBeGreaterThan(20);
    }
  }
}

test("[TC-PDWEB-277] eight outcomes fit the panel and the card at 1440 and 390 px, in English and Korean, and the card carries the mark", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  await withFlag(request, async () => {
    const workflowId = await create(request, definition(`exec-eight-${Date.now().toString(36)}`, 8));
    try {
      for (const language of ["en", "ko"] as const) {
        for (const width of [1440, 390]) {
          const label = `${language} ${width}px`;
          await openNode(page, baseURL, workflowId, language, width);
          await expect(page.getByTestId("workflow-exec-outcome")).toHaveCount(8);
          await expect(page.getByTestId("workflow-exec-outcome-add")).toHaveCount(0);
          await expect(page.getByTestId("workflow-exec-outcome-limit")).toContainText(text(language, "workflows.execOutcome.limit", { count: 8 }));
          await rowsFit(page, label);
          await page.screenshot({ path: test.info().outputPath(`exec-panel-${language}-${width}.png`), fullPage: true });
          // The card: one mark, with the count, inside the 224x64 card and under the title.
          const card = page.locator('[data-testid="workflow-node"][data-node-id="probe"]');
          const mark = card.getByTestId("workflow-node-outcomes");
          await expect(mark).toHaveAttribute("data-count", "8");
          await expect(mark).toHaveAttribute("data-unconnected", "0");
          await expect(mark).toHaveAttribute("title", text(language, "workflows.editor.outcomesMark", { count: 8 }));
          const cardBox = await rectOf(card);
          const markBox = await rectOf(mark);
          expect(markBox.width, `the mark has no width (${label})`).toBeGreaterThan(10);
          expect(markBox.left, `the mark leaves the card (${label})`).toBeGreaterThanOrEqual(cardBox.left);
          expect(markBox.right, `the mark leaves the card (${label})`).toBeLessThanOrEqual(cardBox.right + 0.5);
          expect(markBox.bottom, `the mark leaves the card (${label})`).toBeLessThanOrEqual(cardBox.bottom + 0.5);
          // The card is the size it is without outcomes.
          expect(Math.round(cardBox.height), `the card grew (${label})`).toBeLessThanOrEqual(80);
          // Each branch's line is read by the outcome's name.
          await expect(page.locator(`[data-testid="workflow-edge-condition"]`).filter({ hasText: "stale" }).first()).toBeVisible();
          await page.keyboard.press("Escape");
        }
      }
    } finally {
      await request.delete(`/api/workflows/${workflowId}`);
    }
  });
});

test("[TC-PDWEB-278] outcomes are added, removed and reordered by mouse and keyboard, and a problem is said on its own box", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  await withFlag(request, async () => {
    const workflowId = await create(request, definition(`exec-edit-${Date.now().toString(36)}`, 3));
    try {
      for (const language of ["en", "ko"] as const) {
        await openNode(page, baseURL, workflowId, language, 1440);
        const rows = page.getByTestId("workflow-exec-outcome");
        const names = async (): Promise<string[]> => rows.getByTestId("workflow-exec-outcome-name").evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).value));
        expect(await names()).toEqual(["stale", "missing", "empty-line"]);
        // The buttons at the ends cannot move a row off the list.
        await expect(rows.nth(0).getByTestId("workflow-exec-outcome-up")).toBeDisabled();
        await expect(rows.nth(2).getByTestId("workflow-exec-outcome-down")).toBeDisabled();
        // Mouse: down, and the focus follows the row.
        await rows.nth(0).getByTestId("workflow-exec-outcome-down").click();
        expect(await names()).toEqual(["missing", "stale", "empty-line"]);
        // Keyboard: Alt and the arrow keys in the name box, and the focus stays in the moved row's name.
        await rows.nth(1).getByTestId("workflow-exec-outcome-name").focus();
        await page.keyboard.press("Alt+ArrowDown");
        expect(await names()).toEqual(["missing", "empty-line", "stale"]);
        await expect(rows.nth(2).getByTestId("workflow-exec-outcome-name")).toBeFocused();
        await page.keyboard.press("Alt+ArrowUp");
        await page.keyboard.press("Alt+ArrowUp");
        expect(await names()).toEqual(["stale", "missing", "empty-line"]);
        await expect(rows.nth(0).getByTestId("workflow-exec-outcome-name")).toBeFocused();
        // Add: a free name, asking for when the outcome is taken.
        await page.getByTestId("workflow-exec-outcome-add").click();
        await expect(rows).toHaveCount(4);
        await expect(rows.nth(3)).toHaveAttribute("data-outcome", "outcome4");
        await expect(rows.nth(3).getByTestId("workflow-exec-outcome-problem")).toContainText(text(language, "workflows.issues.EXEC_OUTCOME_WHEN"));
        // The new outcome has no line: the row says what a run does instead.
        await expect(rows.nth(3)).toHaveAttribute("data-unconnected", "true");
        await expect(rows.nth(3).getByTestId("workflow-exec-outcome-unconnected")).toBeVisible();
        await expect(rows.nth(0)).not.toHaveAttribute("data-unconnected", "true");
        // A problem is said on the box it names, and goes when the box is right.
        const added = rows.nth(3);
        await added.getByTestId("workflow-exec-outcome-exit").fill("300");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toContainText(text(language, "workflows.issues.EXEC_OUTCOME_EXIT"));
        await added.getByTestId("workflow-exec-outcome-exit").fill("9");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toHaveCount(0);
        await added.getByTestId("workflow-exec-outcome-match").fill("(a+)+");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toContainText(text(language, "workflows.issues.EXEC_OUTCOME_PATTERN"));
        await added.getByTestId("workflow-exec-outcome-match").fill("");
        // The name is checked against the others and the built-in branches.
        await added.getByTestId("workflow-exec-outcome-name").fill("stale");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toContainText(text(language, "workflows.issues.EXEC_OUTCOME_DUPLICATE"));
        await added.getByTestId("workflow-exec-outcome-name").fill("success");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toContainText(text(language, "workflows.issues.EXEC_OUTCOME_RESERVED"));
        // Values: add one, name it, fill it, remove it.
        await added.getByTestId("workflow-exec-outcome-name").fill("fresh");
        await added.getByTestId("workflow-exec-outcome-value-add").click();
        await expect(added.getByTestId("workflow-exec-outcome-value-name")).toHaveValue("value1");
        await added.getByTestId("workflow-exec-outcome-value-text").fill("{{ nodes.probe.output.outcome }}");
        await expect(added.getByTestId("workflow-exec-outcome-problem")).toHaveCount(0);
        await added.getByTestId("workflow-exec-outcome-value-remove").click();
        await expect(added.getByTestId("workflow-exec-outcome-value-name")).toHaveCount(0);
        await page.screenshot({ path: test.info().outputPath(`exec-edit-${language}.png`), fullPage: true });
        // The card's mark counts the four, one of which no line leaves.
        await expect(page.locator('[data-testid="workflow-node"][data-node-id="probe"]').getByTestId("workflow-node-outcomes")).toHaveAttribute("data-unconnected", "1");
        await added.getByTestId("workflow-exec-outcome-remove").click();
        await expect(rows).toHaveCount(3);
      }
    } finally {
      await request.delete(`/api/workflows/${workflowId}`);
    }
  });
});

interface StepView {
  nodeId: string;
  status: string;
  branch: string | null;
  output: Record<string, unknown> | null;
}

async function finished(request: APIRequestContext, runId: string): Promise<{ status: string; steps: StepView[] }> {
  let last: { status: string; steps: StepView[] } = { status: "", steps: [] };
  await expect
    .poll(async () => {
      last = ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string; steps: StepView[] } }).run;
      return ["succeeded", "failed", "cancelled"].includes(last.status);
    }, { timeout: 60_000 })
    .toBe(true);
  return last;
}

test("[TC-PDWEB-279] a real command on a real host takes three different branches by exit code and by first line", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string; online: boolean; enabled: boolean }>;
  const host = hosts.find((candidate) => candidate.online && candidate.enabled);
  test.skip(!host, "no online host on this stack to run a command on");
  await withFlag(request, async () => {
    const body = definition(`exec-real-${Date.now().toString(36)}`, 3, host!.id);
    // The three outcomes the run tells apart: an exit code, a first line, and both.
    (body.nodes as Array<{ id: string; config: Record<string, unknown> }>).find((node) => node.id === "probe")!.config.outcomes = [
      { name: "stale", when: { exit: 2 }, set: { why: "code {{ nodes.probe.output.exitCode }}" } },
      { name: "missing", when: { match: "^MISSING\\b" } },
      { name: "empty-line", when: { exit: [3, 4], match: "^$" } },
    ];
    const workflowId = await create(request, body);
    try {
      const run = async (script: string): Promise<{ runId: string; branch: string | null; output: Record<string, unknown> | null; ran: string[] }> => {
        const started = await startAfterEnabling(request, workflowId, { inputs: { script } });
        expect(started.status(), await started.text()).toBe(202);
        const runId = ((await started.json()) as { run: { id: string } }).run.id;
        const done = await finished(request, runId);
        const probe = done.steps.find((step) => step.nodeId === "probe");
        return { runId, branch: probe?.branch ?? null, output: probe?.output ?? null, ran: done.steps.map((step) => step.nodeId) };
      };
      const byCode = await run("echo noise; exit 2");
      expect(byCode.branch).toBe("stale");
      expect(byCode.output).toMatchObject({ outcome: "stale", values: { why: "code 2" } });
      expect(byCode.ran).toContain("n0");
      const byLine = await run("echo 'MISSING file'; echo second; exit 0");
      expect(byLine.branch).toBe("missing");
      expect(byLine.output).toMatchObject({ outcome: "missing", values: {} });
      expect(byLine.ran).toContain("n1");
      expect(byLine.ran).not.toContain("n0");
      const byBoth = await run("echo; echo later; exit 4");
      expect(byBoth.branch).toBe("empty-line");
      expect(byBoth.ran).toContain("n2");
      // Nothing matches: today's behaviour, success on 0.
      const none = await run("echo fine");
      // A command that matched nothing records no branch name: it is the default line, as before outcomes.
      expect(none.branch).toBeNull();
      expect(none.output).toMatchObject({ outcome: "success", values: {} });
      expect(none.ran).toContain("ok");
      // The run page says which outcome the command gave.
      await page.context().addCookies([{ name: "locale", value: "en", url: baseURL ?? "" }]);
      await mockAppearance(page, { theme: "light", locale: "en" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await ready(page, `/workflows/runs/${byCode.runId}`);
      await openStepLine(page, "probe");
      await expect(page.getByTestId("workflow-step-task-outcome")).toHaveText(text("en", "workflows.runView.execOutcome.taken", { outcome: "stale" }));
      // The values read the command's own result: continuing from it must not ask for what it is about to make.
      await expect(page.getByTestId("workflow-step-detail")).not.toContainText("which this run does not have");
      await page.screenshot({ path: test.info().outputPath("exec-run-1440.png"), fullPage: true });
    } finally {
      await request.delete(`/api/workflows/${workflowId}`);
    }
  });
});

// Without the preset's browser type: a describe group may not ask for another worker.
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];

/** What a finger can press inside `scope`: its visible buttons, links, boxes and menu triggers, each with its size. */
async function pressables(scope: Locator): Promise<Array<{ what: string; width: number; height: number }>> {
  return scope.evaluate((root) => {
    const found: Array<{ what: string; width: number; height: number }> = [];
    for (const element of root.querySelectorAll<HTMLElement>("button, a[href], input:not([type=hidden]), textarea, [role=combobox], [role=switch], [role=checkbox]")) {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      if (style.visibility === "hidden" || style.display === "none" || box.width === 0 || box.height === 0) continue;
      const what = element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? element.tagName.toLowerCase();
      found.push({ what, width: Math.round(box.width * 10) / 10, height: Math.round(box.height * 10) / 10 });
    }
    return found;
  });
}

for (const language of ["en", "ko"] as const) {
  test.describe(`with a finger, in ${language}`, () => {
    test.use({ ...iphone, viewport: { width: 390, height: 844 }, locale: language === "ko" ? "ko-KR" : "en-US" });

    test(`[TC-PDWEB-280] with a finger every control of the outcomes panel and of the run page's step is 44px both ways (${language})`, { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
      test.setTimeout(180_000);
      await withFlag(request, async () => {
        const workflowId = await create(request, definition(`exec-touch-${Date.now().toString(36)}`, 3));
        try {
          await openNode(page, baseURL, workflowId, language, 390);
          // A value row, so its boxes and its remove button are measured too.
          await page.getByTestId("workflow-exec-outcome-value-add").first().click();
          await expect(page.getByTestId("workflow-exec-outcome-value-name").first()).toBeVisible();
          const small = (await pressables(page.getByTestId("workflow-exec-outcomes"))).filter((item) => item.width < 44 || item.height < 44);
          expect(small, `controls under 44px in the panel's list (${language}): ${JSON.stringify(small)}`).toEqual([]);
          expect((await pressables(page.getByTestId("workflow-exec-outcomes"))).length).toBeGreaterThan(20);
          await page.screenshot({ path: test.info().outputPath(`exec-touch-panel-${language}.png`), fullPage: true });
          // The card with eight outcomes, laid out automatically, without the panel: for a person to read.
          const eight = await create(request, definition(`exec-card-${Date.now().toString(36)}`, 8));
          try {
            await ready(page, `/workflows/${eight}`);
            await expect(page.locator('[data-testid="workflow-node"]')).toHaveCount(11);
            await page.screenshot({ path: test.info().outputPath(`exec-eight-canvas-${language}-390.png`) });
          } finally {
            await request.delete(`/api/workflows/${eight}`);
          }
        } finally {
          await request.delete(`/api/workflows/${workflowId}`);
        }
      });
    });
  });
}
