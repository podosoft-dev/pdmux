import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { startAfterEnabling } from "../helpers/workflows-switch";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";

/**
 * The trace beside the graph (`docs/WORKFLOWS.md` §5.7): a docked panel at wide widths and a sheet on a
 * phone, a banner that says plainly nothing was sent, what could not be filled in before the path, and
 * the path drawn on the canvas. A twelve-step workflow and one past run.
 *
 * Geometry, not presence: the panel and the canvas beside it have boxes that do not overlap, the page
 * does not scroll sideways, the unfilled list is above the path, and the canvas still has room.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on; the test turns it on and
 * puts back what it found. The past run is a dry run of notify steps: it reaches no host.
 * ⚠ THE PROOF THAT A TRACE SENDS NOTHING IS THE REQUEST LOG: one POST to the trace route and no other write.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

// The Korean banner's first sentence, read from the catalogue so no translated string is written here.
const koreanBannerStart = (korean.workflows.trace.banner.split(".")[0] ?? "").trim();

const names = ["Plan", "Review", "Build", "Test", "Stage", "Approve", "Announce", "Deploy", "Verify", "Report", "Close", "Archive"];

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [{ key: "build", label: "Build", type: "string", default: "v2" }],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    ...names.map((title, index) => ({
      id: `n${index + 1}`,
      type: "notify",
      name: title,
      config: {
        title: `${title} ${"{{ inputs.build }}"}`,
        // The second to last reads an output nobody gave: the trace reports it before the path.
        message: index === names.length - 2 ? `Done by {{ nodes.n1.output.owner }} ${"😀".repeat(400)}` : `Step ${index + 1} of the release of {{ inputs.build }}`,
      },
      position: { x: 0, y: 128 * (index + 1) },
    })),
  ],
  edges: [{ id: "e0", from: "start", to: "n1", when: "success" }, ...names.slice(1).map((_, index) => ({ id: `e${index + 1}`, from: `n${index + 1}`, to: `n${index + 2}`, when: "success" }))],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string, runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`trace-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    const started = await startAfterEnabling(request, workflowId, { inputs: { build: "v7" }, dryRun: true });
    expect(started.status(), await started.text()).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 30_000 })
      .toBe("succeeded");
    await body(workflowId, runId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rects(page: Page, selectors: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((all) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(all)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box && box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, selectors);
}

async function openTrace(page: Page, width: number): Promise<void> {
  if (width >= 900) await page.getByTestId("workflow-trace").click();
  else {
    await page.getByTestId("workflow-more").click();
    await page.getByTestId("workflow-trace-menu").click();
  }
  await expect(page.getByTestId("workflow-trace-panel")).toBeVisible();
}

const SELECTORS = {
  panel: '[data-testid="workflow-trace-panel"]',
  frame: '[data-testid="workflow-canvas-frame"]',
  banner: '[data-testid="workflow-trace-banner"]',
  unfilled: '[data-testid="workflow-trace-unfilled"]',
  path: '[data-testid="workflow-trace-path"]',
  run: '[data-testid="workflow-trace-run-button"]',
};

for (const scenario of [
  { width: 1440, height: 900, scheme: "light" as const, locale: "en" },
  { width: 1440, height: 900, scheme: "dark" as const, locale: "ko" },
  { width: 390, height: 844, scheme: "light" as const, locale: "ko" },
  { width: 390, height: 844, scheme: "dark" as const, locale: "en" },
]) {
  test.describe(`${scenario.width} ${scenario.scheme} ${scenario.locale}`, () => {
  // A phone is a touch screen: the panel is measured with a coarse pointer, as a finger meets it.
  test.use(scenario.width < 900 ? { hasTouch: true, isMobile: true } : {});
  test(`[TC-PDWEB-294] the trace panel sits beside the graph, says nothing was sent, and lists what is unfilled before the path (${scenario.width} ${scenario.scheme} ${scenario.locale})`, { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(180_000);
    await mockAppearance(page, null);
    await page.context().addCookies([{ name: "locale", value: scenario.locale, url: baseURL ?? "http://localhost:5001" }]);
    await page.emulateMedia({ colorScheme: scenario.scheme });
    await withWorkflow(request, async (workflowId, runId) => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      await ready(page, `/workflows/${workflowId}`);
      const before = await rects(page, { frame: SELECTORS.frame });
      expect(before.frame, "the canvas has no box before the trace").not.toBeNull();
      await openTrace(page, scenario.width);

      const writes: string[] = [];
      page.on("request", (call) => {
        if (call.method() !== "GET" && call.url().includes("/api/")) writes.push(`${call.method()} ${new URL(call.url()).pathname}`);
      });
      await expect(page.getByTestId("workflow-trace-banner")).toBeVisible();
      await expect(page.getByTestId("workflow-trace-banner")).toContainText(scenario.locale === "en" ? "Nothing was sent" : koreanBannerStart);

      // Pick the past run: the select lists the run, and "no past run" first.
      await page.getByTestId("workflow-trace-run").click();
      await page.locator(`[role="option"]`).nth(1).click();
      // Give an output for a step picked by its name, as the canvas shows it: no id is asked for.
      await page.getByTestId("workflow-trace-output-add").click();
      await page.getByTestId("workflow-trace-output-node").click();
      await expect(page.locator(`[role="option"]`).filter({ hasText: /^n\d+$/ })).toHaveCount(0);
      await page.getByRole("option", { name: "Build", exact: true }).click();
      await page.getByTestId("workflow-trace-output-json").fill(JSON.stringify({ owner: "me" }));
      // The trigger content and the inputs are given by hand, and the request carries them as objects.
      await page.getByTestId("workflow-trace-trigger-json").fill(JSON.stringify({ body: { ref: "main" } }));
      await page.getByTestId("workflow-trace-inputs-json").fill(JSON.stringify({ build: "v9" }));
      const [traceResponse] = await Promise.all([
        page.waitForResponse((reply) => reply.url().endsWith("/trace") && reply.request().method() === "POST"),
        page.getByTestId("workflow-trace-run-button").click(),
      ]);
      expect(traceResponse.request().postDataJSON()).toMatchObject({ fromRunId: runId, trigger: { body: { ref: "main" } }, inputs: { build: "v9" } });
      const real = ((await traceResponse.json()) as { trace: Record<string, unknown> }).trace;
      await expect(page.getByTestId("workflow-trace-visit").first()).toBeVisible({ timeout: 30_000 });

      // Everything it asked is one POST to the trace route.
      expect(writes).toEqual([`POST /api/workflows/${workflowId}/trace`]);

      await expect(page.getByTestId("workflow-trace-unfilled-item")).toHaveCount(1);
      await expect(page.getByTestId("workflow-trace-unfilled-item")).toContainText("nodes.n1.output.owner");
      // The start and all twelve steps. A notification is a text for a person: the past run sent that step's text with a mark
      // where the output it reads was missing, and went on to the end (docs/WORKFLOWS.md §2). The trace
      // takes that from the run and lists the template as not given and marked, not as a cause of failure.
      const catalogue = scenario.locale === "en" ? english : korean;
      await expect(page.getByTestId("workflow-trace-visit")).toHaveCount(names.length + 1);
      await expect(page.getByTestId("workflow-trace-unfilled-item")).toHaveAttribute("data-fails", "false");
      await expect(page.getByTestId("workflow-trace-unfilled-item")).toContainText(catalogue.workflows.trace.unfilledWhy.MARKED);
      await expect(page.getByTestId("workflow-trace-end")).toHaveAttribute("data-kind", "succeeded");
      const visits = real.visits as Array<{ nodeId: string; source: string }>;
      expect(visits).toContainEqual(expect.objectContaining({ source: "past-run" }));
      expect(visits).toContainEqual(expect.objectContaining({ nodeId: "n3", source: "given" }));
      // The panel must qualify success exactly when the server had to assume an outcome.
      const ending = visits.some((visit) => visit.source === "assumed") ? "succeeded-if" : "succeeded";
      await expect(page.getByTestId("workflow-trace-end")).toHaveText(catalogue.workflows.trace.end[ending]);
      // A person reads the step's name where the trace says a step, never its id.
      await expect(page.getByTestId("workflow-trace-unfilled-name")).toContainText("Close");
      await expect(page.getByTestId("workflow-trace-unfilled-name")).not.toContainText("n11");
      // The path is drawn on the canvas: visited cards carry a status and say where the output came from.
      await expect(page.locator('[data-testid="workflow-node"][data-status="succeeded"]').first()).toBeVisible();
      await expect(page.locator('[data-testid="workflow-node"][data-status="failed"]')).toHaveCount(0);
      // A long text is folded, and showing all of it keeps whole characters.
      const fold = page.getByTestId("workflow-trace-fold").first();
      await fold.scrollIntoViewIfNeeded();
      await expect(fold).toBeVisible();
      await fold.click();
      await expect(page.locator('[data-testid="workflow-trace-input"] pre').filter({ hasText: "😀😀😀" }).first()).toBeVisible();

      await page.getByTestId("workflow-trace-body").evaluate((element) => (element.scrollTop = 0));
      await page.screenshot({ path: test.info().outputPath(`trace-${scenario.width}-${scenario.scheme}-${scenario.locale}.png`) });

      if (scenario.width < 900) {
        // Everything a finger presses in the panel is 44 px: buttons and select triggers and fields. A control drawn smaller (a
        // switch) is pressed through a 44 px area around it (`tap-area`, a pseudo-element its box does not include), so for one
        // under 44 px the browser is asked what a finger 21.5 px above and below its centre would press.
        const small = await page.getByTestId("workflow-trace-panel").evaluate((panel) => {
          const pressedAround = (element: HTMLElement): boolean => {
            const body = element.closest<HTMLElement>('[data-testid="workflow-trace-body"]');
            const kept = { body: body?.scrollTop ?? 0, x: window.scrollX, y: window.scrollY };
            element.scrollIntoView({ block: "center" });
            const box = element.getBoundingClientRect();
            const hits = (dy: number): boolean => {
              const point = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2 + dy);
              return point !== null && (point === element || element.contains(point));
            };
            const pressed = hits(-21.5) && hits(21.5);
            if (body) body.scrollTop = kept.body;
            window.scrollTo(kept.x, kept.y);
            return pressed;
          };
          return [...panel.querySelectorAll<HTMLElement>("button, [role=combobox], textarea, input, a")]
            .map((element) => ({ element, id: element.dataset.testid ?? element.tagName, height: element.getBoundingClientRect().height, width: element.getBoundingClientRect().width }))
            .filter((item) => item.height > 0 && item.height < 43.5 && !pressedAround(item.element))
            .map(({ id, height, width }) => ({ id, height, width }));
        });
        expect(small, "something a finger presses is under 44 px").toEqual([]);
      }
      const box = await rects(page, SELECTORS);
      for (const key of ["panel", "frame", "banner", "unfilled", "path", "run"]) expect(box[key], `${key} has no box`).not.toBeNull();
      const viewport = { width: scenario.width, height: scenario.height };
      expect(box.panel!.right, "the panel leaves the screen").toBeLessThanOrEqual(viewport.width + 0.5);
      expect(box.panel!.bottom, "the panel leaves the screen").toBeLessThanOrEqual(viewport.height + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page scrolls sideways").toBeLessThanOrEqual(viewport.width);
      // The unfilled list comes before the path, in the panel's own scroll.
      expect(box.unfilled!.top, "the unfilled list is under the path").toBeLessThan(box.path!.top);
      expect(box.banner!.width).toBeGreaterThan(200);
      if (scenario.width >= 900) {
        expect(box.panel!.left, "the panel covers the canvas").toBeGreaterThanOrEqual(box.frame!.right - 0.5);
        expect(box.frame!.width, "the canvas has no room beside the panel").toBeGreaterThan(400);
        expect(box.panel!.width).toBeGreaterThanOrEqual(380);
        expect(box.panel!.width).toBeLessThanOrEqual(430);
      } else {
        expect(box.panel!.left).toBeLessThanOrEqual(0.5);
        expect(box.panel!.width).toBeGreaterThanOrEqual(viewport.width - 1);
        expect(box.frame!.height, "no canvas is left over the sheet").toBeGreaterThan(150);
        expect(box.panel!.top, "the sheet is under the canvas").toBeGreaterThanOrEqual(box.frame!.bottom - 150);
      }
      // The panel's one filled button is its trace button; Save is not filled while the panel is open.
      await expect(page.getByTestId("workflow-save")).not.toHaveClass(/bg-primary/);

      // The states a real definition does not reach here are drawn from the real answer with its ending changed: the same
      // panel, the same words. Looked at with the eye; the counts below only keep the sentence from being the id.
      const states: Array<[string, (trace: Record<string, unknown>) => Record<string, unknown>, string, string]> = [
        ["withheld", (trace) => ({ ...trace, notes: [{ kind: "withheld", code: "TRIGGER_WITHHELD", nodeId: "n11", pass: null, message: "x" }] }), "workflow-trace-notes", ""],
        ["failed", (trace) => ({ ...trace, visits: (trace.visits as unknown[]).slice(0, 12), end: { kind: "failed", nodeId: "n11", code: "TEMPLATE_MISSING", message: "x" } }), "workflow-trace-end", "Close"],
        ["cannot-tell", (trace) => ({ ...trace, visits: (trace.visits as unknown[]).slice(0, 3), unfilled: [], end: { kind: "cannot-tell", nodeId: "n3", code: "PATTERN_NOT_RUN", message: "x" } }), "workflow-trace-end", "Build"],
        ["answer-needed", (trace) => ({ ...trace, visits: (trace.visits as unknown[]).slice(0, 3), unfilled: [], end: { kind: "cannot-tell", nodeId: "n3", code: "ANSWER_NEEDED", message: "x" } }), "workflow-trace-end", "Build"],
        ["premise", (trace) => ({ ...trace, unfilled: [], end: { kind: "succeeded", nodeId: "n12", code: null, message: "x" }, visits: (trace.visits as Array<Record<string, unknown>>).map((visit, index) => (index === 2 ? { ...visit, source: "assumed" } : visit)) }), "workflow-trace-end", ""],
        ["too-large", (trace) => ({ ...trace, visits: (trace.visits as unknown[]).slice(0, 4), unfilled: [], end: { kind: "too-large", nodeId: "n5", code: "TRACE_TOO_LARGE", message: "x" } }), "workflow-trace-end", "Stage"],
      ];
      for (const [state, patch, anchor, name] of states) {
        await page.route("**/api/workflows/*/trace", (route) => route.fulfill({ json: { trace: patch(structuredClone(real)) } }));
        await page.getByTestId("workflow-trace-run-button").click();
        await expect(page.getByTestId(anchor)).toBeVisible();
        if (state === "answer-needed") await expect(page.getByTestId("workflow-trace-end")).toContainText(scenario.locale === "en" ? "chooses which way" : korean.workflows.trace.end["cannot-tell"].split("{node}")[1]!.split(".")[1]!.trim().slice(0, 6));
        if (state === "premise") await expect(page.getByTestId("workflow-trace-end")).toHaveText(catalogue.workflows.trace.end["succeeded-if"]);
        if (name) {
          await expect(page.getByTestId("workflow-trace-end")).toContainText(name);
          await expect(page.getByTestId("workflow-trace-end")).not.toContainText(/\bn\d+\b/);
        }
        if (state === "premise") {
          // What an assumption is stands behind the hint beside the path's title.
          const words = (scenario.locale === "en" ? english : korean).workflows.trace;
          await page.getByTestId("workflow-trace-path").getByTestId("info-hint").first().click();
          await expect(page.getByTestId("info-hint-content")).toContainText(words.premise);
          await page.keyboard.press("Escape");
        }
        await page.getByTestId(anchor).scrollIntoViewIfNeeded();
        await page.screenshot({ path: test.info().outputPath(`trace-${state}-${scenario.width}-${scenario.scheme}-${scenario.locale}.png`) });
        await page.unroute("**/api/workflows/*/trace");
      }

      // A request the server refused for its size (413): a sentence with the limits, and no code beside it.
      await page.route("**/api/workflows/*/trace", (route) => route.fulfill({ status: 413, json: { success: false, error: { code: "PAYLOAD_TOO_LARGE", message: "A trace's request is at most 262144 bytes", statusCode: 413 } } }));
      await page.getByTestId("workflow-trace-run-button").click();
      const refused = page.getByTestId("workflow-trace-failure");
      await expect(refused).toBeVisible();
      await expect(refused).toHaveText(scenario.locale === "en" ? english.workflows.trace.sizeBad : korean.workflows.trace.sizeBad);
      await expect(refused).not.toContainText(/PAYLOAD_TOO_LARGE|\b413\b/);
      await refused.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`trace-refused-${scenario.width}-${scenario.scheme}-${scenario.locale}.png`) });
      await page.unroute("**/api/workflows/*/trace");

      // Closing gives the canvas its width back, and the marks go.
      await page.getByTestId("workflow-trace-close").click();
      await expect(page.getByTestId("workflow-trace-panel")).toHaveCount(0);
      await expect(page.locator('[data-testid="workflow-node"][data-status]')).toHaveCount(0);
      const after = await rects(page, { frame: SELECTORS.frame });
      expect(Math.abs(after.frame!.width - before.frame!.width), "the canvas did not get its width back").toBeLessThanOrEqual(1);
    });
  });
  });
}

test("[TC-PDWEB-295] outputs that are not a list are refused in the panel, and a trace makes no run", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await openTrace(page, 1440);
    // An output row with no step picked is not an output: the button waits, and the note says why.
    await page.getByTestId("workflow-trace-output-add").click();
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await expect(page.getByTestId("workflow-trace-outputs-note")).toHaveClass(/text-status-danger/);
    await page.getByTestId("workflow-trace-output-node").click();
    await page.getByRole("option", { name: "Build", exact: true }).click();
    await page.getByTestId("workflow-trace-output-json").fill("not json");
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await page.getByTestId("workflow-trace-output-json").fill("");
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await page.getByTestId("workflow-trace-output-remove").click();
    await expect(page.getByTestId("workflow-trace-output-row")).toHaveCount(0);
    // The trigger content and the inputs are objects, checked before anything is sent, and each names itself when it is not one.
    await page.getByTestId("workflow-trace-trigger-json").fill("[1]");
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await expect(page.getByTestId("workflow-trace-trigger-note")).toHaveClass(/text-status-danger/);
    await page.getByTestId("workflow-trace-trigger-json").fill("");
    await page.getByTestId("workflow-trace-inputs-json").fill("{nope");
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await expect(page.getByTestId("workflow-trace-inputs-note")).toHaveClass(/text-status-danger/);
    await page.getByTestId("workflow-trace-inputs-json").fill(JSON.stringify({ build: "x".repeat(300_000) }));
    await expect(page.getByTestId("workflow-trace-run-button")).toBeDisabled();
    await expect(page.getByTestId("workflow-trace-size-bad")).toBeVisible();
    await page.getByTestId("workflow-trace-inputs-json").fill("");
    await expect(page.getByTestId("workflow-trace-run-button")).toBeEnabled();
    const posts: string[] = [];
    page.on("request", (call) => {
      if (call.method() !== "GET" && call.url().includes("/api/")) posts.push(call.method());
    });
    await page.getByTestId("workflow-trace-run-button").click();
    await expect(page.getByTestId("workflow-trace-unfilled")).toBeVisible({ timeout: 30_000 });
    expect(posts).toEqual(["POST"]);
    // No run was made by the trace: the one past run is still the only one.
    const runs = (await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs: unknown[] };
    expect(runs.runs).toHaveLength(1);
  });
});
