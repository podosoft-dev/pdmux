import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import { text, type Language } from "../helpers/catalogue";

/**
 * A repeat group: the editor draws a frame around the steps it runs again, the step a pass goes
 * back from carries a return mark and no line runs back up to the frame; the run page says which
 * pass the group is on and labels each timeline line with its pass.
 *
 * Geometry, not presence: every card of the group lies inside the frame, nothing outside lies on
 * it, no line crosses a card, and the return mark stays inside its card.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns
 * it on and puts back what it found.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** The worked example, made small: a person reviews a plan up to three times, then the run goes on or hands over. */
const definition = (name: string, group = "Review the plan"): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "review", type: "repeat", name: group, config: { max: 3 }, position: { x: -16, y: 128 } },
    { id: "plan", type: "notify", group: "review", name: "Write the plan", config: { title: "Plan, pass {{ repeat.review.pass }}" }, position: { x: 0, y: 168 } },
    {
      id: "check",
      type: "approval",
      group: "review",
      name: "Read the plan",
      config: { title: "Pass {{ repeat.review.pass }} of {{ repeat.review.max }}", options: [{ id: "ok", label: "Go on" }, { id: "revise", label: "Revise" }] },
      position: { x: 0, y: 296 },
    },
    { id: "build", type: "notify", name: "Build it", config: { title: "Built" }, position: { x: 0, y: 480 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: "Three passes did not settle the plan." }, position: { x: 288, y: 480 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "review", when: "success" },
    { id: "e2", from: "plan", to: "check", when: "success" },
    { id: "e3", from: "check", to: "review", when: "revise" },
    { id: "e4", from: "review", to: "build", when: "done" },
    { id: "e5", from: "review", to: "person", when: "exhausted" },
  ],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>, group?: string): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`repeat-${Date.now().toString(36)}`, group) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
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
      out[key] = box && (box.width > 0 || box.height > 0) ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, selectors);
}

const within = (outer: Rect, inner: Rect): boolean => inner.left >= outer.left - 0.5 && inner.top >= outer.top - 0.5 && inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;
const apart = (a: Rect, b: Rect): boolean => a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;

/** Points 4px apart along every drawn line, and whether any falls in a card that is not one of its ends. */
async function linesThroughCards(page: Page): Promise<string[]> {
  const ends = Object.fromEntries((definition("").edges as Array<{ id: string; from: string; to: string }>).map((edge) => [edge.id, [edge.from, edge.to]]));
  return page.evaluate((lines) => {
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="workflow-node"]')].map((card) => ({ id: card.dataset.nodeId ?? "", box: card.getBoundingClientRect() }));
    const hits: string[] = [];
    for (const edge of document.querySelectorAll<SVGPathElement>(".svelte-flow__edge path.svelte-flow__edge-path")) {
      const id = edge.closest(".svelte-flow__edge")?.getAttribute("data-id") ?? "";
      const [source, target] = lines[id] ?? ["", ""];
      const matrix = edge.getScreenCTM();
      if (!matrix) continue;
      const length = edge.getTotalLength();
      for (let at = 0; at <= length; at += 4) {
        const local = edge.getPointAtLength(at);
        const x = matrix.a * local.x + matrix.c * local.y + matrix.e;
        const y = matrix.b * local.x + matrix.d * local.y + matrix.f;
        for (const card of cards) {
          if (card.id === source || card.id === target) continue;
          if (x > card.box.left + 1 && x < card.box.right - 1 && y > card.box.top + 1 && y < card.box.bottom - 1) hits.push(`${source}->${target} through ${card.id}`);
        }
      }
    }
    return [...new Set(hits)];
  }, ends);
}

test("[TC-PDWEB-178] the editor frames a repeat group's steps and marks the way back on the step", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await ready(page, `/workflows/${workflowId}`);
      const frame = page.locator('[data-testid="workflow-frame"][data-node-id="review"]');
      await expect(frame).toBeVisible();
      await expect(frame.getByTestId("workflow-frame-passes")).toContainText("3");
      await page.screenshot({ path: test.info().outputPath(`repeat-editor-${width}.png`), fullPage: true });

      const box = await rects(page, {
        frame: '[data-testid="workflow-frame"][data-node-id="review"]',
        head: '[data-testid="workflow-frame"][data-node-id="review"] [data-testid="workflow-frame-head"]',
        plan: '[data-testid="workflow-node"][data-node-id="plan"]',
        check: '[data-testid="workflow-node"][data-node-id="check"]',
        mark: '[data-testid="workflow-node"][data-node-id="check"] [data-testid="workflow-node-again"]',
        build: '[data-testid="workflow-node"][data-node-id="build"]',
        person: '[data-testid="workflow-node"][data-node-id="person"]',
      });
      for (const key of Object.keys(box)) expect(box[key], `${key} has no box at ${width}`).not.toBeNull();
      expect(within(box.frame!, box.plan!), "the plan is not inside the frame").toBe(true);
      expect(within(box.frame!, box.check!), "the check is not inside the frame").toBe(true);
      expect(box.plan!.top, "the first step sits on the frame's header").toBeGreaterThanOrEqual(box.head!.bottom - 0.5);
      expect(apart(box.frame!, box.build!), "a step outside lies on the frame").toBe(true);
      expect(apart(box.frame!, box.person!), "a step outside lies on the frame").toBe(true);
      expect(within(box.check!, box.mark!), "the return mark leaves its card").toBe(true);
      expect(box.mark!.width).toBeGreaterThan(0);
      // No line runs back up to the frame, and no drawn line crosses a card.
      await expect(page.locator('[data-testid="workflow-edge"][data-source="check"][data-target="review"]')).toHaveCount(0);
      expect(await linesThroughCards(page)).toEqual([]);
    }

    // The mark is the way back's menu: its branch can change, and it can go.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await page.locator('[data-testid="workflow-node"][data-node-id="check"] [data-testid="workflow-node-again"]').click();
    await expect(page.locator('[data-testid="workflow-node-again-option"][data-when="revise"]')).toBeVisible();
    await expect(page.getByTestId("workflow-node-again-delete")).toBeVisible();
    await page.keyboard.press("Escape");

    // The group's panel holds the most passes, and no time limit or retry of its own.
    await page.locator('[data-testid="workflow-frame"][data-node-id="review"] [data-testid="workflow-frame-head"]').click();
    await expect(page.locator("#node-timeout")).toHaveCount(0);
  });
});

test("[TC-PDWEB-179] a run's frame says the pass it is on, and each timeline line its pass", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    let runId = "";
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    const answer = async (option: string): Promise<void> => {
      let stepId = "";
      await expect
        .poll(async () => {
          const approvals = ((await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ stepId: string; runId: string }> }).approvals;
          stepId = approvals.find((item) => item.runId === runId)?.stepId ?? "";
          return stepId;
        }, { timeout: 20_000 })
        .not.toBe("");
      expect((await request.post(`/api/workflows/approvals/${stepId}`, { data: { option } })).ok()).toBe(true);
    };
    await answer("revise");

    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/runs/${runId}`);
    const frame = page.locator('[data-testid="workflow-frame"][data-node-id="review"]');
    await expect(frame).toHaveAttribute("data-pass", "2", { timeout: 15_000 });
    await expect(frame).toHaveAttribute("data-max", "3");
    await expect(frame.getByTestId("workflow-frame-passes")).toHaveText(/2.*3/);
    await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="check"][data-pass="1"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="check"][data-pass="2"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="check"][data-pass="2"] [data-testid="workflow-timeline-pass"]')).toBeVisible();
    // The card shows the latest pass: waiting for an answer again.
    await expect(page.locator('[data-testid="workflow-node"][data-node-id="check"]')).toHaveAttribute("data-status", "waiting");
    await page.screenshot({ path: test.info().outputPath("repeat-run-1440.png"), fullPage: true });

    await answer("ok");
    await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "succeeded", { timeout: 20_000 });
    await expect(frame).toHaveAttribute("data-status", "succeeded");
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, `/workflows/runs/${runId}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: test.info().outputPath("repeat-run-390.png"), fullPage: true });
  });
});

/** The longest name the editor allows (120 characters), so the head has the least room to give. */
const LONGEST = `Review the plan with the whole team until nobody has a question left, ${"and then some more ".repeat(6)}`.slice(0, 120);

/** A run whose group answered "revise" on every pass and left by its out-of-passes branch. */
async function exhaustedRun(request: APIRequestContext, body: (runId: string) => Promise<void>, group = LONGEST): Promise<void> {
  await withWorkflow(
    request,
    async (workflowId) => {
      let runId = "";
      await expect
        .poll(async () => {
          const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
          if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
          return started.status();
        }, { timeout: 10_000 })
        .toBe(202);
      for (let pass = 1; pass <= 3; pass += 1) {
        let stepId = "";
        await expect
          .poll(async () => {
            const approvals = ((await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ stepId: string; runId: string }> }).approvals;
            stepId = approvals.find((item) => item.runId === runId)?.stepId ?? "";
            return stepId;
          }, { timeout: 20_000 })
          .not.toBe("");
        expect((await request.post(`/api/workflows/approvals/${stepId}`, { data: { option: "revise" } })).ok()).toBe(true);
        // The next pass opens a new approval; wait for the old one to be gone.
        await expect.poll(async () => ((await (await request.get("/api/workflows/approvals")).json()) as { approvals: Array<{ stepId: string }> }).approvals.some((item) => item.stepId === stepId), { timeout: 20_000 }).toBe(false);
      }
      await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 30_000 }).toBe("handed-over");
      try {
        await body(runId);
      } finally {
        await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
      }
    },
    group,
  );
}

async function openRun(page: Page, baseURL: string | undefined, runId: string, language: Language, width: number): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: language, url: baseURL ?? "" }]);
  await mockAppearance(page, { theme: "light", locale: language });
  await page.setViewportSize({ width, height: 900 });
  await ready(page, `/workflows/runs/${runId}`);
  await expect(page.locator('[data-testid="workflow-frame"][data-node-id="review"]')).toHaveAttribute("data-pass", "3", { timeout: 15_000 });
}

test("[TC-PDFLOW-313] a group that ran out of passes does not say it succeeded: its chip carries the out-of-passes state word, in both languages", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  await exhaustedRun(request, async (runId) => {
    for (const language of ["en", "ko"] as const) {
      await openRun(page, baseURL, runId, language, 1440);
      const frame = page.locator('[data-testid="workflow-frame"][data-node-id="review"]');
      await expect(frame).toHaveAttribute("data-status", "out-of-passes");
      const chip = frame.getByTestId("workflow-step-status");
      const word = text(language, "workflows.stepStatus.out-of-passes");
      // The word is on the chip whole at this width, and it is not the success word.
      await expect(chip).toContainText(word);
      await expect(chip).not.toContainText(text(language, "workflows.stepStatus.succeeded"));
      // The count of passes stays, in words, as the run says it.
      await expect(frame.getByTestId("workflow-frame-passes")).toContainText(text(language, "workflows.runView.passOf", { pass: 3, max: 3 }));
      // The timeline's line for the group says the same one word.
      await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="review"] [data-testid="workflow-step-status"]').first()).toContainText(word);
    }
  }, "Review");
});

type Head = { height: number; headWidth: number; nameWidth: number; nameShown: string; chipInside: boolean; passesInside: boolean; chipCompact: boolean; chipName: string; passesName: string | null; passesText: string };

async function headFacts(page: Page): Promise<Head> {
  return page.evaluate(() => {
    const head = document.querySelector<HTMLElement>('[data-testid="workflow-frame"][data-node-id="review"] [data-testid="workflow-frame-head"]')!;
    const box = head.getBoundingClientRect();
    const name = head.querySelector<HTMLElement>('span.truncate')!.getBoundingClientRect();
    const chip = head.querySelector<HTMLElement>('[data-testid="workflow-step-status"]')!;
    const chipBox = chip.getBoundingClientRect();
    const passes = head.querySelector<HTMLElement>('[data-testid="workflow-frame-passes"]')!;
    const passesBox = passes.getBoundingClientRect();
    const inside = (b: DOMRect): boolean => b.left >= box.left - 0.5 && b.right <= box.right + 0.5 && b.top >= box.top - 0.5 && b.bottom <= box.bottom + 0.5;
    const el = head.querySelector<HTMLElement>('span.truncate')!;
    return {
      height: box.height,
      headWidth: box.width,
      nameWidth: name.width,
      nameShown: el.scrollWidth > el.clientWidth + 0.5 ? "cut" : "whole",
      chipInside: inside(chipBox),
      passesInside: inside(passesBox),
      chipCompact: chip.hasAttribute("data-compact"),
      chipName: chip.querySelector("[role=img]")?.getAttribute("aria-label") ?? chip.textContent?.trim() ?? "",
      passesName: passes.getAttribute("aria-label"),
      passesText: passes.textContent?.trim() ?? "",
    };
  });
}

/** One line, the name never below 4rem, the chip and the count whole or folded, and the room given up in the set order. */
function expectHead(facts: Head, language: Language, where: string): void {
  expect(facts.height, `${where}: the head is one line`).toBeLessThanOrEqual(38.5);
  expect(facts.nameWidth, `${where}: the name keeps its 64px`).toBeGreaterThanOrEqual(63.5);
  expect(facts.chipInside, `${where}: the chip is inside the head`).toBe(true);
  expect(facts.passesInside, `${where}: the count is inside the head`).toBe(true);
  // Folded to the icon, the word is the chip's accessible name; written whole it is the text: either way it is there.
  expect(facts.chipName.length, `${where}: the chip has a word`).toBeGreaterThan(0);
  // The count is the sentence, or its short form with the sentence as its name.
  const sentence = text(language, "workflows.runView.passOf", { pass: 3, max: 3 });
  if (facts.passesName !== null) {
    expect(facts.passesName).toBe(sentence);
    expect(facts.passesText).toBe("3/3");
    expect(facts.chipCompact, `${where}: the word folds to an icon before the count is shortened`).toBe(true);
  } else expect(facts.passesText).toBe(sentence);
}

for (const [code, width, tag] of [["TC-PDFLOW-314", 1440, "1440"], ["TC-PDFLOW-315", 390, "390"]] as const) {
  test(`[${code}] a run's frame head stays one line at ${tag}px with the longest name, in both languages`, { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(180_000);
    await exhaustedRun(request, async (runId) => {
      for (const language of ["en", "ko"] as const) {
        await openRun(page, baseURL, runId, language, width);
        // Let the fit settle: it measures after the first paint.
        await expect.poll(async () => (await headFacts(page)).nameWidth, { timeout: 5_000 }).toBeGreaterThanOrEqual(63.5);
        const facts = await headFacts(page);
        expectHead(facts, language, `${language} ${width}`);
        await page.screenshot({ path: test.info().outputPath(`repeat-head-${language}-${width}.png`) });
      }
    });
  });
}

type LabelFacts = { edge: string; label: string; box: Rect; ownPointsInBox: number; otherPointsInBox: number; visibleLinePoints: number; coveredPoints: number };

/** Each branch label's box against the drawn lines: which of their points fall in it, and whether the label is what is on top there. */
async function labelFacts(page: Page): Promise<LabelFacts[]> {
  return page.evaluate(() => {
    const out: LabelFacts[] = [];
    const paths = [...document.querySelectorAll<SVGPathElement>(".svelte-flow__edge path.svelte-flow__edge-path")].map((path) => ({ id: path.closest(".svelte-flow__edge")?.getAttribute("data-id") ?? "", path }));
    for (const chip of document.querySelectorAll<HTMLElement>('[data-testid="workflow-edge"]')) {
      const id = chip.dataset.edgeId ?? "";
      const label = chip.querySelector<HTMLElement>('[data-testid="workflow-edge-condition"], [data-testid="workflow-edge-label"]');
      if (!label) continue;
      const rect = label.getBoundingClientRect();
      const facts: LabelFacts = { edge: id, label: label.textContent?.trim() ?? "", box: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height } as never, ownPointsInBox: 0, otherPointsInBox: 0, visibleLinePoints: 0, coveredPoints: 0 };
      for (const { id: pathId, path } of paths) {
        const matrix = path.getScreenCTM();
        if (!matrix) continue;
        const length = path.getTotalLength();
        for (let at = 0; at <= length; at += 2) {
          const local = path.getPointAtLength(at);
          const x = matrix.a * local.x + matrix.c * local.y + matrix.e;
          const y = matrix.b * local.x + matrix.d * local.y + matrix.f;
          if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
          if (pathId === id) facts.ownPointsInBox += 1;
          else facts.otherPointsInBox += 1;
          const top = document.elementFromPoint(x, y);
          if (top && label.contains(top)) facts.coveredPoints += 1;
          else facts.visibleLinePoints += 1;
        }
      }
      out.push(facts);
    }
    return out;
  });
}

test("[TC-PDWEB-260] in the dark editor no line is drawn across a branch label, at 100% and zoomed out", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    await mockAppearance(page, { theme: "dark", locale: "en" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await expect(page.getByTestId("workflow-canvas-zoom")).toBeVisible();
    const seen: Array<{ zoom: string; facts: LabelFacts[] }> = [];
    for (const clicks of [0, 2]) {
      for (let i = 0; i < clicks; i += 1) await page.getByTestId("workflow-zoom-out").click();
      await page.waitForTimeout(400);
      const zoom = (await page.getByTestId("workflow-zoom-level").textContent())?.trim() ?? "";
      const facts = await labelFacts(page);
      seen.push({ zoom, facts });
      const exhausted = page.locator('[data-testid="workflow-edge"][data-when="exhausted"]');
      await expect(exhausted).toHaveCount(1);
      const box = await exhausted.locator('[data-testid="workflow-edge-condition"], [data-testid="workflow-edge-label"]').boundingBox();
      if (box) await page.screenshot({ path: test.info().outputPath(`repeat-label-${zoom.replace("%", "")}.png`), clip: { x: Math.max(0, box.x - 60), y: Math.max(0, box.y - 40), width: box.width + 120, height: box.height + 80 } });
      for (const one of facts) {
        expect(one.visibleLinePoints, `${zoom}: a line is drawn across the label "${one.label}" of ${one.edge} (own ${one.ownPointsInBox}, other ${one.otherPointsInBox})`).toBe(0);
      }
    }
    await test.info().attach("label-facts.json", { body: JSON.stringify(seen, null, 1), contentType: "application/json" });
  });
});
