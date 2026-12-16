import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A judge that asks several times (`docs/WORKFLOWS.md` §3.5), set in the editor and kept by the real server. No run is started
 * and no AI is asked: how its answers read is `apps/web/test/workflow-groups-ui/workflow-judge-votes.ui.spec.ts`.
 */
const NO_HOST = "00000000-0000-4000-8000-000000000000";
const choices = [{ id: "ready", description: "Every step has a test" }, { id: "hold", description: "Anything else" }];

test("[TC-PDWEB-434] several answers are set in the editor, saved, and there when it is opened again", async ({ page, request }) => {
  const created = await request.post("/api/workflows", {
    data: {
      definition: {
        schema: "pdmux.workflow/v1", name: `judge-votes-${Date.now().toString(36)}`, inputs: [],
        nodes: [
          { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
          { id: "judge", type: "agent.judge", config: { hostId: NO_HOST, prompt: "Is it ready?", choices }, position: { x: 0, y: 128 } },
        ],
        edges: [{ id: "e1", from: "start", to: "judge", when: "success" }],
      },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${id}`);
    await page.locator('[data-testid="workflow-node"][data-node-id="judge"]').click();
    await expect(page.getByTestId("workflow-choice-unanimous")).toHaveCount(0);
    await page.locator('[id="node-judge-votes"]').fill("3");
    await page.getByTestId("workflow-choice-unanimous").first().click();
    await page.locator('[id="node-judge-undecided"]').click();
    await page.getByRole("option", { name: "hold" }).click();
    await page.getByTestId("workflow-node-panel-apply").click();
    await page.getByTestId("workflow-save").click();
    await expect
      .poll(async () => {
        const { workflow } = (await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
        return workflow.definition.nodes.find((node) => node.id === "judge")?.config;
      }, { timeout: 10_000 })
      .toEqual({ hostId: NO_HOST, prompt: "Is it ready?", votes: 3, undecided: "hold", choices: [{ ...choices[0], unanimous: true }, choices[1]] });

    await ready(page, `/workflows/${id}`);
    await page.locator('[data-testid="workflow-node"][data-node-id="judge"]').click();
    await expect(page.locator('[id="node-judge-votes"]')).toHaveValue("3");
    await expect(page.locator('[id="node-judge-undecided"]')).toHaveText("hold");
    await expect(page.getByTestId("workflow-choice-unanimous").first()).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("workflow-choice-unanimous").nth(1)).toHaveAttribute("aria-checked", "false");
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});
