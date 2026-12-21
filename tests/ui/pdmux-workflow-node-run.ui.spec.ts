import { type APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { createHost } from "../helpers/vm-fleet";
import { openStepLine } from "../helpers/workflow-step";

/**
 * 「Run only this node」 (`docs/WORKFLOWS.md` §5.10) against the real server, with no AI asked: the judge's host has no agent, so
 * the run is recorded, its one step fails there, and nothing is sent. What an answer looks like is
 * `apps/web/test/workflow-groups-ui/workflow-node-run.ui.spec.ts`.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns it on and puts back what it found.
 */

const at = (y: number): { x: number; y: number } => ({ x: 0, y });
const definition = (hostId: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name: `node-run-${Date.now().toString(36)}`,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at(0) },
    { id: "read", type: "host.exec", name: "Read the plan", config: { hostId, command: "cat", args: ["plan.md"] }, position: at(128) },
    // This test observes the failed step on the page, without waiting for offline host retries.
    { id: "judge", type: "agent.judge", name: "Is it ready", retry: { attempts: 0, delayMs: 0 }, config: { hostId, prompt: "Ready?\n{{ nodes.read.output.stdout }}", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] }, position: at(256) },
  ],
  edges: [{ id: "e1", from: "start", to: "read", when: "success" }, { id: "e2", from: "read", to: "judge", when: "success" }],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let hostId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    hostId = await createHost(request, "node-run");
    const created = await request.post("/api/workflows", { data: { definition: definition(hostId) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    if (hostId) await request.delete(`/api/hosts/${hostId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

const runsOf = async (request: APIRequestContext, workflowId: string): Promise<Array<{ id: string; status: string; onlyNodeId?: string }>> =>
  ((await (await request.get(`/api/workflows/runs?workflowId=${workflowId}`)).json()) as { runs: Array<{ id: string; status: string; onlyNodeId?: string }> }).runs;

test("[TC-PDWEB-432] a judge runs by itself from its settings, and its run says so in the list and on its page", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  await withWorkflow(request, async (workflowId) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await page.locator('[data-testid="workflow-node"][data-node-id="judge"]').click();
    const section = page.getByTestId("workflow-node-run");
    await section.getByTestId("workflow-node-run-open").click();
    // A value it reads is missing: the server says so, and no run is made.
    await section.getByTestId("workflow-node-run-submit").click();
    await expect(section.getByTestId("workflow-node-run-failure")).toBeVisible();
    expect(await runsOf(request, workflowId)).toEqual([]);
    await section.locator('[data-key="nodes.read.output.stdout"]').getByTestId("workflow-node-run-input").fill("Step one, with a test.");
    await section.getByTestId("workflow-node-run-submit").click();
    // Heard on the page's own stream: the host has no agent, so the one step fails and nothing was asked.
    await expect(section.getByTestId("workflow-node-run-failed")).toBeVisible({ timeout: 30_000 });
    const runs = await runsOf(request, workflowId);
    expect(runs).toMatchObject([{ status: "failed", onlyNodeId: "judge" }]);

    await ready(page, `/workflows/${workflowId}?tab=runs`);
    await expect(page.getByTestId("workflow-run-only-word")).toBeVisible();
    await expect(page.getByTestId("workflow-run-dry-word")).toHaveCount(0);

    await ready(page, `/workflows/runs/${runs[0]!.id}`);
    await expect(page.getByTestId("workflow-run-header").getByTestId("workflow-run-only-word")).toBeVisible();
    await expect(page.locator('[data-testid="workflow-timeline-entry"][data-node-id="read"]').getByTestId("workflow-timeline-carried")).toHaveText("Filled in");
    await openStepLine(page, "judge");
    await expect(page.getByTestId("workflow-step-retry")).toBeVisible();
    await expect(page.getByTestId("workflow-step-skip")).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      const word = await page.getByTestId("workflow-run-header").getByTestId("workflow-run-only-word").boundingBox();
      expect(word!.x + word!.width, `the word leaves the screen at ${width}`).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: test.info().outputPath(`node-run-page-${width}.png`) });
    }
  });
});
