import { type APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A repeat group whose first step is a command that reads what the group's last step said. In the first pass nothing has said
 * anything: the command is not sent, the run page says which value was missing and how to go round it, and the hand-over
 * after the group, which reads the same value, goes out with a mark in its place.
 *
 * ⚠ NO HOST IS NEEDED: the step fails before its host is looked for. The id below is no host's.
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns it on and puts back what it found.
 */
const SAID = "{{ nodes.check.output.stdout }}";
const NO_HOST = "00000000-0000-4000-8000-000000000000";

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "loop", type: "repeat", name: "Until it passes", config: { max: 2 }, position: { x: 0, y: 110 } },
    { id: "clean", type: "host.exec", name: "Clean the folder", group: "loop", config: { hostId: NO_HOST, command: "rm", args: ["-r", `work/${SAID}`] }, position: { x: 0, y: 220 } },
    { id: "check", type: "host.exec", name: "Run the checks", group: "loop", config: { hostId: NO_HOST, command: "make", args: ["check"] }, position: { x: 0, y: 330 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: `The checks said: ${SAID}` }, position: { x: 0, y: 440 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "loop", when: "success" },
    { id: "e2", from: "clean", to: "check", when: "success" },
    { id: "e3", from: "check", to: "loop", when: "failure" },
    { id: "e4", from: "loop", to: "person", when: "failure" },
  ],
});

async function withRun(request: APIRequestContext, body: (runId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`first-pass-${Date.now().toString(36)}`) } });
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
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 })
      .toBe("handed-over");
    await body(runId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

test("[TC-PDAUTO-163] [TC-PDAUTO-173] a command in the first pass is held, and the hand-over after it still goes out", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await withRun(request, async (runId) => {
    const { run } = (await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string; code: string | null; message: string | null }> } };
    const clean = run.steps.find((step) => step.nodeId === "clean");
    expect(clean).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    expect(clean?.message).toContain("args.1: nodes.check.output.stdout");
    expect(run.steps.some((step) => step.nodeId === "check" && step.status !== "skipped")).toBe(false);

    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await ready(page, `/workflows/runs/${runId}`);
      await expect(page.getByTestId("workflow-run-handoff-message")).toHaveText("The checks said: —");
      const entry = page.locator('[data-testid="workflow-timeline-entry"][data-node-id="clean"]');
      await entry.click();
      // The sentence of the reader's language names what was missing and the condition to add.
      const main = page.getByTestId("workflow-run-main");
      await expect(main).toContainText("nodes.check.output.stdout");
      await expect(main).toContainText("{{ repeat.loop.pass }}");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: test.info().outputPath(`first-pass-${width}.png`), fullPage: true });
    }
  });
});
