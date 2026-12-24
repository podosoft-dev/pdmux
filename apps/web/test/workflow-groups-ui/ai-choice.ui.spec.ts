import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openIn, word, type Lang } from "./node-panel.fixture";
import { definition as pickRun, took, TOOK } from "./pick-rows.fixture";
import { openRun } from "./run-rows.fixture";

/** Choosing an AI by name: in the editor's panel, on the run's page, and in the window that makes a new workflow. */
const caps = (id: string, label: string, permissions: string[]) => ({ id, label, source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["low", "high"], permissions, models: [] });
const PROGRAMS = [caps("claude", "Claude Code", ["acceptEdits", "auto", "bypass"]), caps("codex", "Codex", ["acceptEdits"])];
const row = (key: string, label: string, spec: object, more: object = {}) => ({ id: key, key, kind: "members" in spec ? "list" : "ai", label, enabled: true, spec, revision: 1, programMissing: false, workflowCount: 0, inUse: 0, resting: null, createdAt: "", updatedAt: "", ...more });
const LONG = "A very long name that somebody gave the AI for the hardest work of the whole team";
const AIS = [row("claude-top", "Claude top", { program: "claude", model: "opus" }), row("codex-high", LONG, { program: "codex" }), row("gemini", "Gemini", { program: "gemini" }, { enabled: false }), row("hard", "Hard work", { members: ["claude-top", "codex-high"], minLeftPct: 5, whenBusy: "wait", whenNone: "stop" })];
const position = { x: 0, y: 0 };
const flow = (pick: object, start: object) => ({
  schema: WORKFLOW_SCHEMA, name: "Fix", inputs: [], allowBypass: true,
  nodes: [{ id: "go", type: "trigger.manual", config: {}, position }, { id: "pick", type: "session.pick", name: "Pick a session", config: pick, position }, { id: "start", type: "agent.start", name: "Start the CLI", config: start, position }],
  edges: [{ id: "e1", from: "go", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "start", when: "success" }],
});
const nodes = async (page: Page): Promise<Record<string, unknown>> => JSON.parse(await page.getByTestId("draft-nodes").innerText()) as Record<string, unknown>;
const SIZES = [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }], ["small", { width: 320, height: 850 }]] as const;

for (const [size, viewport] of SIZES) for (const lang of ["en", "ko"] as const satisfies Lang[]) {
  test(`[TC-PDAUTO-816] a pick chooses an AI by name, and says which start still runs its own program (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openIn(page, flow({ want: "shell", program: "claude" }, { program: "claude", model: "opus", permissionMode: "acceptEdits" }), "pick", `lang=${lang}`, { ais: AIS, programs: PROGRAMS });
    await expect(panel.locator('[data-field="program"]')).toHaveCount(1);
    await panel.getByTestId("workflow-field-ai").click();
    // One that is off is not offered; a list is, under its own heading.
    await expect(page.locator("[data-ai]")).toHaveCount(3);
    await shot(page, `pick-ai-open-${size}-${lang}`);
    await page.locator('[data-ai="codex-high"]').click();
    await expect(panel.locator('[data-field="program"]')).toHaveCount(0);
    await expect(panel.getByTestId("workflow-ai-own-start")).toContainText("Start the CLI");
    await panel.getByTestId("workflow-field-ai").scrollIntoViewIfNeeded();
    await shot(page, `pick-ai-${size}-${lang}`);
    expect(await clipped(page, '[data-field="ai"]')).toEqual([]);
    expect(await nodes(page)).toMatchObject({ pick: { want: "shell", ai: "codex-high" }, start: { program: "claude", model: "opus" } });
    await panel.getByTestId("workflow-ai-let-follow").click();
    await expect(panel.getByTestId("workflow-ai-own-start")).toHaveCount(0);
    expect((await nodes(page)).start).toEqual({ permissionMode: "acceptEdits" });
    // Back to a program of its own: the one it had.
    await panel.getByTestId("workflow-field-ai").click();
    await page.getByRole("option", { name: word(lang, "sheet/aiOwn") }).click();
    expect((await nodes(page)).pick).toEqual({ want: "shell", program: "claude" });
  });

  test(`[TC-PDAUTO-816] a start shows that it follows the pick, and may name a program instead (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openIn(page, flow({ want: "shell", ai: "hard" }, { permissionMode: "bypass" }), "start", `lang=${lang}`, { ais: AIS, programs: PROGRAMS });
    await expect(panel.getByTestId("workflow-field-program")).toContainText("Pick a session");
    await expect(panel.getByTestId("workflow-follows-pick")).toContainText("Hard work");
    for (const field of ["model", "effort"]) await expect(panel.locator(`[data-field="${field}"]`)).toHaveCount(0);
    await expect(panel.getByTestId("workflow-ai-asks-nothing")).toHaveText(word(lang, "sheet/aiAsksNothing"));
    await panel.getByTestId("workflow-ai-asks-nothing").scrollIntoViewIfNeeded();
    await shot(page, `start-follows-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="workflow-node-panel"]')).toEqual([]);
    await panel.getByTestId("workflow-field-program").click();
    await page.locator('[data-program="codex"]').click();
    await expect(panel.locator('[data-field="model"]')).toHaveCount(1);
    await expect(panel.getByTestId("workflow-ai-asks-nothing")).toHaveCount(0);
    await panel.getByTestId("workflow-field-program").click();
    await page.getByTestId("workflow-program-any").click();
    expect((await nodes(page)).start).toEqual({ permissionMode: "bypass" });
  });

  test(`[TC-PDAUTO-816] the run's page names the AI and why others were passed over (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const ai = { id: "x", name: "codex-high", label: LONG, list: "hard", program: "codex", model: "gpt-5.3-codex", effort: "high", revision: 3, sameProgram: false, usage: "unknown" };
    await openRun(page, `lang=${lang}`, took({ ...TOOK, ai, aiPassed: [{ name: "claude-top", why: "used-up" }, { name: "local", why: "resting" }] }), pickRun());
    const result = page.getByTestId("workflow-step-result");
    if (!(await result.isVisible())) await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
    await expect(result.locator('[data-key="ai"] dd')).toContainText("gpt-5.3-codex");
    const passed = page.getByTestId("workflow-pick-ais");
    await expect(passed.getByRole("listitem")).toHaveCount(2);
    await expect(passed).toContainText(word(lang, "runView/pick/aiWhy/used-up"));
    // Said in words, and not listed again as raw output.
    await expect(page.getByTestId("workflow-step-output")).not.toContainText("aiPassed");
    await passed.scrollIntoViewIfNeeded();
    await shot(page, `run-ai-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
  });
}

test("[TC-PDAUTO-816] a name that is gone, off or could not be checked stays chosen and is said", async ({ page }) => {
  for (const [ais, name, why] of [[AIS, "nobody", "unknown"], [AIS, "gemini", "off"], [null, "hard", "unread"]] as const) {
    await page.goto("about:blank");
    const panel = await openIn(page, flow({ want: "shell", ai: name }, {}), "pick", "lang=en", { ais, programs: PROGRAMS });
    await expect(panel.getByTestId("workflow-ai-problem")).toHaveAttribute("data-problem", why);
    expect((await nodes(page)).pick).toEqual({ want: "shell", ai: name });
  }
});

/** The window that makes a workflow, with what the server answers for the AIs; what it creates is kept. */
async function gallery(page: Page, ais: unknown, query = "lang=en"): Promise<unknown[]> {
  const made: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/ais") return ais === null ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { ais } });
    if (path === "/api/ai-programs") return route.fulfill({ json: { programs: [], catalog: PROGRAMS } });
    if (path === "/api/http-connections") return route.fulfill({ json: { connections: [] } });
    if (path === "/api/workflows" && route.request().method() === "POST") {
      made.push((route.request().postDataJSON() as { definition: unknown }).definition);
      return route.fulfill({ status: 201, json: { id: "w9", name: "New" } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=gallery&${query}`);
  await expect(page.getByTestId("template-coder")).toBeVisible();
  return made;
}
const card = (page: Page, id: string) => page.locator(`[data-testid="workflow-template"][data-template="${id}"]`);
type Made = { nodes: Array<{ type: string; config: Record<string, unknown> }> };
const chosenIn = (definition: unknown) => (definition as Made).nodes.filter(({ type }) => type === "session.pick" || type === "agent.start").map(({ config }) => [config.ai, config.program]);

for (const [size, viewport] of SIZES) for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDAUTO-734] a new workflow uses the AI the person chooses among the enabled ones (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const made = await gallery(page, AIS, `lang=${lang}`);
    await expect(page.getByTestId("template-coder-select")).toContainText("Claude top");
    await shot(page, `gallery-ai-${size}-${lang}`);
    await page.getByTestId("template-coder-select").click();
    await expect(page.locator("[data-ai]")).toHaveCount(3);
    await page.locator('[data-ai="hard"]').click();
    await card(page, "alertInvestigation").click();
    await expect.poll(() => made.length).toBe(1);
    expect(chosenIn(made[0])).toEqual([["hard", undefined], [undefined, undefined]]);
  });

  test(`[TC-PDAUTO-734] with no AI on it says so, and a program is the person's to choose (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const made = await gallery(page, AIS.map((one) => ({ ...one, enabled: false })), `lang=${lang}`);
    await expect(page.getByTestId("template-coder-none")).toHaveText(word(lang, "gallery/aiNone"));
    // No host has said what it has: nothing is chosen for the person, and no workflow is made without a choice.
    await card(page, "alertInvestigation").click();
    await expect(page.locator('[data-testid="template-problem"][data-field="coder"]')).toBeVisible();
    await shot(page, `gallery-none-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="template-coder"]')).toEqual([]);
    expect(made).toEqual([]);
    await page.getByTestId("template-coder-select").click();
    await page.locator('[data-program="codex"]').click();
    await card(page, "alertInvestigation").click();
    await expect.poll(() => made.length).toBe(1);
    expect(chosenIn(made[0])).toEqual([[undefined, "codex"], [undefined, "codex"]]);
  });
}

test("[TC-PDAUTO-734] AIs that could not be read are not called none, and a template without a coding step needs no choice", async ({ page }) => {
  const made = await gallery(page, null);
  await expect(page.getByTestId("template-coder-none")).toHaveAttribute("data-why", "unread");
  await card(page, "scheduledCheck").click();
  await expect.poll(() => made.length).toBe(1);
});

test("[TC-PDAUTO-734] a run without a person is not made with an AI that would stop to ask", async ({ page }) => {
  await gallery(page, AIS);
  await page.getByTestId("template-coder-select").click();
  await page.locator('[data-ai="codex-high"]').click();
  await card(page, "githubIssues").click();
  await page.locator('[data-template-field="project"]').fill("acme/shop");
  await page.locator('[data-template-field="label"]').fill("queue");
  await expect(page.getByTestId("template-no-auto")).toContainText("no auto mode");
  await expect(page.getByTestId("template-create")).toBeDisabled();
  await shot(page, "gallery-no-auto");
  await page.getByTestId("template-coder-select").click();
  await page.locator('[data-ai="claude-top"]').click();
  await expect(page.getByTestId("template-no-auto")).toHaveCount(0);
  await expect(page.getByTestId("template-create")).toBeEnabled();
});
