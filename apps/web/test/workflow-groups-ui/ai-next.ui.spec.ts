import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openIn, word } from "./node-panel.fixture";

/** An AI named by an answer, by the issue's label, or to differ from an earlier pick, and a judge of another company. */
const caps = (id: string, label: string) => ({ id, label, source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: [], permissions: ["auto"], models: [] });
const PROGRAMS = [caps("claude", "Claude Code"), caps("codex", "Codex")];
const row = (key: string, label: string, program: string) => ({ id: key, key, kind: "ai", label, enabled: true, spec: { program }, revision: 1, programMissing: false, workflowCount: 0, inUse: 0, resting: null, createdAt: "", updatedAt: "" });
const AIS = [row("easy", "Easy work", "claude"), row("hard", "A very long name that somebody gave the AI for the hardest work of the whole team", "codex")];
const position = { x: 0, y: 0 };
const step = (id: string, type: string, config: object, name?: string) => ({ id, type, config, position, ...(name ? { name } : {}) });
const FLOW = {
  schema: WORKFLOW_SCHEMA, name: "Fix", inputs: [],
  nodes: [step("go", "trigger.manual", {}), step("find", "issue.find", { connection: "github", project: "acme/app" }, "Find an issue"), step("sort", "agent.judge", { prompt: "How hard?", model: "opus", choices: [{ id: "easy" }, { id: "hard" }] }, "Sort it"), step("first", "session.pick", { want: "shell", ai: "easy" }, "First pick"), step("pick", "session.pick", { want: "shell", ai: "easy" }, "Second look")],
  edges: [["go", "find", "success"], ["find", "sort", "found"], ["sort", "first", "easy"], ["first", "pick", "success"]].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
};
const node = async (page: Page, id: string): Promise<unknown> => (JSON.parse(await page.getByTestId("draft-nodes").innerText()) as Record<string, unknown>)[id];

for (const [size, viewport] of [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }], ["small", { width: 320, height: 850 }]] as const) for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDAUTO-816] a pick takes its AI from an answer, a label and another program (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openIn(page, FLOW, "pick", `lang=${lang}`, { ais: AIS, programs: PROGRAMS });
    const field = (name: string) => panel.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
    await field("aiByLabel").getByTestId("workflow-ai-pair-add").click();
    await field("aiByLabel").getByTestId("workflow-ai-label").fill("big");
    await field("aiByLabel").getByTestId("workflow-ai-pair-ai").click();
    await page.locator('[data-ai="hard"]').click();
    await field("labelsOf").getByTestId("workflow-field-labelsOf").click();
    await page.getByRole("option", { name: "Find an issue" }).click();
    await field("aiOtherThan").getByTestId("workflow-field-aiOtherThan").click();
    await page.getByRole("option", { name: "First pick" }).click();
    await field("aiSameIfAlone").getByRole("switch").click();
    expect(await node(page, "pick")).toEqual({ want: "shell", ai: "easy", aiByLabel: [{ label: "big", ai: "hard" }], labelsOf: "find", aiOtherThan: "first", aiSameIfAlone: true });
    await field("aiByLabel").scrollIntoViewIfNeeded();
    await shot(page, `next-pick-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="workflow-node-panel"]')).toEqual([]);
    await panel.getByTestId("workflow-field-ai").click();
    await page.locator("[data-answer]").filter({ hasText: "Sort it" }).click();
    await expect(field("aiFrom").getByTestId("workflow-ai-pair")).toHaveCount(2);
    expect(await node(page, "pick")).toMatchObject({ ai: "{{ nodes.sort.output.choice }}", aiFrom: ["easy", "hard"] });
    await field("ai").scrollIntoViewIfNeeded();
    await shot(page, `next-answer-${size}-${lang}`);
  });

  test(`[TC-PDAUTO-816] a judge says that what it reads goes to another company, only when it may (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openIn(page, FLOW, "sort", `lang=${lang}`, { ais: AIS, programs: PROGRAMS });
    const vendor = panel.getByTestId("workflow-ai-vendor");
    const choose = async (key: string): Promise<void> => {
      await panel.getByTestId("workflow-field-ai").click();
      await page.locator(`[data-ai="${key}"]`).click();
    };
    await expect(vendor).toHaveCount(0);
    await choose("easy");
    await expect(vendor).toHaveCount(0);
    await choose("hard");
    await expect(vendor).toHaveText(word(lang, "sheet/aiJudgeVendor"));
    await vendor.scrollIntoViewIfNeeded();
    await shot(page, `next-judge-${size}-${lang}`);
    expect(await node(page, "sort")).not.toHaveProperty("model");
  });
}
