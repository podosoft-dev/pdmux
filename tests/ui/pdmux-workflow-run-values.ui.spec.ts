import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The editor's list of values a field can use names the run's own three, and the trace says of one
 * that it is settled when the run starts.
 *
 * ⚠ EXCLUSIVE: the editor is there only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found. The workflow is never started, so nothing runs on a host.
 */

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 110 } },
    { id: "ask", type: "agent.prompt", config: { session: "pick", text: "Work under the run {{ run.id }}" }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "ask", when: "success" },
  ],
});

test("[TC-PDWEB-442] [TC-PDFLOW-991] the editor lists the run's values and the trace makes none up", async ({ page, request }) => {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-values-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;

    // A name the run does not have is refused where it is written.
    const refused = definition("refused");
    (refused.nodes as Array<{ config: Record<string, unknown> }>)[2]!.config.text = "{{ run.secret }}";
    const answer = await request.post("/api/workflows", { data: { definition: refused } });
    expect(answer.status()).toBe(400);
    expect(await answer.text()).toContain("TEMPLATE_SYNTAX");

    const traced = await request.post(`/api/workflows/${workflowId}/trace`, { data: {} });
    expect(traced.ok(), await traced.text()).toBe(true);
    expect(await traced.text()).toContain("run.id is settled when the run starts");

    await ready(page, `/workflows/${workflowId}`);
    await page.locator('[data-testid="workflow-node"][data-node-type="agent.prompt"]').click();
    const panel = page.getByTestId("workflow-node-panel");
    await expect(panel).toBeVisible();
    await panel.getByTestId("info-hint").first().click();
    const hint = page.getByTestId("info-hint-content");
    for (const value of ["{{ run.id }}", "{{ run.workflowId }}", "{{ run.dryRun }}"]) await expect(hint).toContainText(value);
    const box = await hint.boundingBox();
    const size = page.viewportSize();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(size!.width);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
