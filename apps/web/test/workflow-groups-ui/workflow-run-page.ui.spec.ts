import { applyRunEdit, parseWorkflow, RUN_EDIT_KEPT, traceWorkflow, WORKFLOW_SCHEMA, type RunEdit, type WorkflowDefinition } from "@pdmux/core";
import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

const HOST = "11111111-1111-4111-8111-111111111111";
const command = (word: string): Record<string, unknown> => ({ hostId: HOST, command: "echo", args: [word] });
const DEFINITION = {
  schema: WORKFLOW_SCHEMA, name: "Ship", inputs: ["tag", "finish", "note"].map((key) => ({ key, label: key, type: "text" })),
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] }, position: { x: 0, y: 120 } },
    { id: "review", type: "repeat", config: { max: 3 }, position: { x: 0, y: 240 } },
    { id: "cmd", type: "host.exec", group: "review", name: "Look", config: command("one"), position: { x: 0, y: 320 } },
    { id: "nudge", type: "host.exec", group: "review", name: "Nudge", config: command("nudge"), position: { x: 0, y: 440 } },
  ],
  edges: [["start", "gate", "success"], ["gate", "review", "go"], ["cmd", "nudge", "success"], ["nudge", "review", "success"]].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
} as unknown as WorkflowDefinition;
const at = "2026-12-16T03:00:00Z";
const step = (nodeId: string, nodeType: string, status: string) => ({
  id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
  started: true, createdAt: at, startedAt: at, finishedAt: status === "succeeded" ? at : null,
});
const RUN = {
  id: "run-1", workflowId: "w1", workflowName: "Ship", version: 3, revision: 4, status: "needs-attention", trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", startedByName: "Owner",
  createdAt: at, startedAt: at, finishedAt: null, inputs: { tag: "v0.23.0", finish: "" }, steps: [step("start", "trigger.manual", "succeeded"), step("gate", "approval", "waiting")],
  definition: null as WorkflowDefinition | null, changes: [], held: false,
};

/** The server's half: it applies an edit as the engine does, and refuses a body that names what an edit never changes, as the API does. */
async function open(page: Page, query: string, changed: Partial<typeof RUN> = {}): Promise<{ run: typeof RUN; sent: unknown[] }> {
  const state = { run: { ...structuredClone(RUN), ...changed }, sent: [] as unknown[] };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: state.run, definition: DEFINITION, programs: [], connections: [], hosts: [], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path === "/api/workflows") return route.fulfill({ json: { workflows: [] } });
    if (path === "/api/workflows/runs/run-1/edits") {
      const { revision, ...edit } = route.request().postDataJSON() as RunEdit & { revision: number };
      state.sent.push(edit);
      const refuse = (status: number, code: string) => route.fulfill({ status, json: { error: { code, message: code } } });
      if (revision !== state.run.revision) return refuse(409, "RUN_REVISION_CHANGED");
      if ("node" in edit && Object.keys(edit.node).some((key) => key !== "type" && (RUN_EDIT_KEPT as readonly string[]).includes(key))) return refuse(400, "VALIDATION_ERROR");
      const made = applyRunEdit(state.run.definition ?? DEFINITION, edit, new Set(["start", "gate"]));
      if (!made.ok) return refuse(409, made.code);
      state.run = { ...state.run, revision: revision + 1, definition: made.definition };
      return route.fulfill({ json: { run: state.run, nodeId: made.nodeId } });
    }
    return route.fulfill({ json: { run: state.run } });
  });
  await page.goto(`/?part=run-page&${query}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
  return state;
}
/** The boxes of these nodes, all read at one moment, once the graph has stopped moving (a click on a step pans it). */
const restingBoxes = (page: Page, ids: string[]) => page.evaluate(async (wanted) => {
  const graph = document.querySelector<HTMLElement>(".svelte-flow__viewport")!;
  for (let still = 0, seen = ""; still < 10; seen = graph.style.transform) {
    await new Promise((drawn) => requestAnimationFrame(drawn));
    still = graph.style.transform === seen ? still + 1 : 0;
  }
  return wanted.map((id) => ({ id, box: document.querySelector(`.svelte-flow__node[data-id="${id}"]`)!.getBoundingClientRect().toJSON() as { x: number; y: number; width: number; height: number } }));
}, ids);

test("[TC-PDWEB-476] a step inside a repeat group is edited and saved on the run page, and stays inside the group's frame", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await open(page, "lang=en");
  const node = (id: string): Locator => page.locator(`.svelte-flow__node[data-id="${id}"]`);
  await node("nudge").click();
  await page.getByTestId("workflow-step-edit").click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  await page.locator("#node-name").fill("Nudge harder");
  await page.getByTestId("workflow-node-panel-apply").click();
  await expect(page.getByTestId("workflow-node-panel")).toHaveCount(0);
  await expect(node("nudge")).toContainText("Nudge harder");
  expect(server.sent).toEqual([{ action: "update", nodeId: "nudge", node: { type: "host.exec", name: "Nudge harder", config: command("nudge") } }]);
  expect(server.run.definition?.nodes.find((found) => found.id === "nudge")?.group).toBe("review");
  // In the picture: the step's box is inside the group's, as its unedited neighbour's is.
  const [group, ...inside] = await restingBoxes(page, ["review", "cmd", "nudge"]);
  const frame = group!.box;
  for (const { id, box: inner } of inside) {
    expect(inner.x, id).toBeGreaterThanOrEqual(frame.x - 1);
    expect(inner.y, id).toBeGreaterThanOrEqual(frame.y - 1);
    expect(inner.x + inner.width, id).toBeLessThanOrEqual(frame.x + frame.width + 1);
    expect(inner.y + inner.height, id).toBeLessThanOrEqual(frame.y + frame.height + 1);
  }
  await shot(page, "run-edit-in-group");
});

for (const look of [{ name: "desktop", width: 1440, height: 900, query: "lang=en" }, { name: "phone", width: 390, height: 844, query: "lang=ko" }, { name: "dark", width: 1440, height: 900, query: "lang=ko&dark" }]) {
  test(`[TC-PDWEB-475] a run held back by its workflow says why it waits and links to the workflow, ${look.name}`, async ({ page }) => {
    await page.setViewportSize(look);
    await open(page, look.query, { status: "queued", held: true, steps: [], startedAt: null as unknown as string });
    const held = page.getByTestId("workflow-run-held");
    await expect(held).toBeVisible();
    await expect(held.getByRole("link")).toHaveAttribute("href", "/workflows/w1");
    expect(await clipped(page, '[data-testid="workflow-run-held"]')).toEqual([]);
    await shot(page, `run-held-${look.name}`);
  });

  test(`[TC-PDWEB-472] the run page shows what the run was started with, and which inputs were left out, ${look.name}`, async ({ page }) => {
    await page.setViewportSize(look);
    await open(page, look.query);
    const inputs = page.getByTestId("workflow-run-inputs");
    await expect(inputs).toContainText("v0.23.0");
    await expect(inputs).toContainText("finish");
    expect(await clipped(page, '[data-testid="workflow-run-inputs"]')).toEqual([]);
    await shot(page, `run-inputs-${look.name}`);
  });

  test(`[TC-PDWEB-500] the branch a step took and a turn with no code read as words, never as their ids, ${look.name}`, async ({ page }) => {
    await page.setViewportSize(look);
    const steps = [
      step("start", "trigger.manual", "succeeded"), { ...step("cmd", "host.exec", "succeeded"), branch: "success", output: { exitCode: 2, outcome: "stale", values: {}, unconnected: true } },
      { ...step("work", "agent.task", "failed"), finishedAt: at, code: "TURN_FAILED", output: { actions: [{ what: "turn", at, outcome: "failed" }] } },
    ];
    const definition = { ...DEFINITION, inputs: [], nodes: [DEFINITION.nodes[0], { ...DEFINITION.nodes[3], group: undefined }, { id: "work", type: "agent.task", name: "Work", config: { text: "Do it", result: "line", outcomes: [{ name: "done", pattern: "^D" }] }, position: { x: 0, y: 440 } }], edges: [{ id: "a", from: "start", to: "cmd", when: "success" }, { id: "b", from: "cmd", to: "work", when: "success" }] } as unknown as WorkflowDefinition;
    await open(page, look.query, { status: "failed", inputs: {} as never, steps: steps as never, definition });
    const words = (look.query.startsWith("lang=ko") ? ko : en).workflows;
    await page.locator('[data-step-id="s-cmd"] [data-testid="workflow-timeline-entry"]').click();
    await expect(page.getByTestId("workflow-step-task-outcome")).toContainText(words.conditions.success);
    await expect(page.locator('[data-testid="workflow-timeline-action"][data-what="turn"]')).toContainText(words.runView.task.turnUnfinished);
    await expect(page.locator('[data-testid="workflow-timeline-action"][data-what="turn"]')).not.toContainText("failed");
    expect(await clipped(page, '[data-testid="workflow-timeline"]')).toEqual([]);
    await page.getByTestId("workflow-step-task-outcome").scrollIntoViewIfNeeded();
    await shot(page, `step-branch-${look.name}`);
  });

  test(`[TC-PDWEB-477] the trace says which missing value fails the run, and which it was only not given, ${look.name}`, async ({ page }) => {
    await page.setViewportSize(look);
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA, name: "Clean", inputs: [{ key: "folder", label: "Folder", type: "text" }],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "probe", type: "host.exec", config: command("ready"), position: { x: 0, y: 100 } },
        { id: "note", type: "host.exec", config: { hostId: HOST, command: "echo", args: ["{{ nodes.probe.output.stdout }}"] }, position: { x: 0, y: 200 } },
        { id: "clean", type: "host.exec", name: "Clean the folder", config: { hostId: HOST, command: "rm", args: ["-rf", "work/{{ inputs.folder }}"] }, position: { x: 0, y: 300 } },
      ],
      edges: [["start", "probe"], ["probe", "note"], ["note", "clean"]].map(([from, to], index) => ({ id: `e${index}`, from, to, when: "success" })),
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/test/trace") return route.fulfill({ json: parsed.definition });
      if (path.endsWith("/trace")) return route.fulfill({ json: { trace: traceWorkflow({ definition: parsed.definition, inputs: {}, inputsNotGiven: [] }) } });
      return route.fulfill({ json: { runs: [] } });
    });
    await page.goto(`/?part=trace&${look.query}`);
    await page.getByTestId("workflow-trace-run-button").click();
    // What a real run fails at stands on the page; what is said of the others is behind the hint beside the title.
    const { unfilledFails, unfilledRest } = (look.query.includes("lang=ko") ? ko : en).workflows.trace;
    await expect(page.getByTestId("workflow-trace-unfilled-note")).toHaveText(unfilledFails);
    await page.getByTestId("workflow-trace-unfilled").scrollIntoViewIfNeeded();
    await page.getByTestId("workflow-trace-unfilled").getByTestId("info-hint").click();
    await expect(page.getByTestId("info-hint-content")).toHaveText(unfilledRest);
    await page.keyboard.press("Escape");
    expect(await clipped(page)).toEqual([]);
    await shot(page, `trace-${look.name}`);
  });
}
