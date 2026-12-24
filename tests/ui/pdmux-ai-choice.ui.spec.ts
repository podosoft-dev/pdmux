import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The main path of choosing an AI by name, with the real server behind every answer: an administrator adds an AI and a list
 * of it, a new workflow is made with the list, and switching the AI off names that workflow before it happens.
 */
const AI = "e2e-choice-ai";
const LIST = "e2e-choice-list";
const made: string[] = [];
let flagWas = false;

async function remove(request: APIRequestContext): Promise<void> {
  for (const id of made.splice(0)) await request.delete(`/api/workflows/${id}`);
  for (const key of [LIST, AI]) await request.delete(`/api/ais/${key}?confirm=true`);
}

test.describe("choosing an AI by name", { tag: "@exclusive" }, () => {
  test.beforeAll(async ({ request }) => {
    const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
    flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    await remove(request);
  });
  test.afterAll(async ({ request }) => {
    await remove(request);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  });

  test("[TC-PDAUTO-816] [TC-PDAUTO-734] is added in the settings, chosen for a new workflow, and named before it is switched off", async ({ page, request }) => {
    await ready(page, "/workflows?preferences=aiPrograms");
    await page.getByTestId("ai-add").click();
    await page.locator("#ai-label").fill("E2E choice AI");
    await expect(page.locator("#ai-key")).toHaveValue(AI);
    await page.getByTestId("ai-program").click();
    await page.locator('[role="option"][data-value="claude"]').click();
    await page.locator("#ai-model").fill("somebody/new-model");
    await page.locator("#ai-maxConcurrent").fill("2");
    await page.getByTestId("ai-save").click();
    const ai = page.locator(`[data-testid=ai-row][data-ai="${AI}"]`);
    await expect(ai.getByTestId("ai-facts")).toContainText("0/2");

    await page.getByTestId("ai-list-add").click();
    await page.locator("#ai-label").fill("E2E choice list");
    await page.getByTestId("ai-member-add").click();
    await page.locator(`[role="option"][data-value="${AI}"]`).click();
    await page.getByTestId("ai-save").click();
    await expect(page.locator(`[data-testid=ai-row][data-ai="${LIST}"]`)).toContainText("E2E choice AI");

    await ready(page, "/workflows");
    await page.getByTestId("workflow-new").click();
    await page.getByTestId("template-coder-select").click();
    await page.locator(`[data-ai="${LIST}"]`).click();
    await page.locator('[data-testid="workflow-template"][data-template="alertInvestigation"]').click();
    await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}/);
    const id = /\/workflows\/([0-9a-f-]{36})/.exec(page.url())![1]!;
    made.push(id);
    const { workflow } = (await (await request.get(`/api/workflows/${id}`)).json()) as { workflow: { name: string; definition: { nodes: Array<{ type: string; config: Record<string, unknown> }> } } };
    const config = (type: string) => workflow.definition.nodes.find((node) => node.type === type)?.config;
    expect(config("session.pick")).toEqual({ want: "shell", ai: LIST });
    expect(config("agent.start")).toEqual({ permissionMode: "default" });

    await ready(page, "/workflows?preferences=aiPrograms");
    await ai.getByTestId("ai-toggle").click();
    const confirm = page.getByTestId("ai-confirm");
    await expect(confirm.locator(`[data-testid=ai-use][data-workflow="${id}"]`)).toContainText(workflow.name);
    // The list has no other AI, so that step has none left.
    await expect(confirm.locator("[data-others-left=false]")).toHaveCount(1);
    await expect(confirm.getByTestId("ai-use-lists")).toContainText(LIST);
    await page.getByTestId("ai-confirm-go").click();
    await expect(ai.getByTestId("ai-toggle")).toHaveAttribute("aria-checked", "false");
    const { ais } = (await (await request.get("/api/ais")).json()) as { ais: Array<{ key: string; enabled: boolean }> };
    expect(ais.find(({ key }) => key === AI)?.enabled).toBe(false);
  });

  test("[TC-PDAUTO-819] a workflow whose AI is not there says so in the editor, until the settings over it add one", async ({ page, request }) => {
    await remove(request);
    const position = { x: 0, y: 0 };
    const definition = {
      schema: "pdmux.workflow/v1", name: "E2E missing AI", inputs: [], blocks: [{ id: "fix", inputs: [], entry: "pick", nodes: [{ id: "pick", type: "session.pick", position, config: { want: "shell", ai: AI } }], edges: [], exits: [{ from: "pick", when: "success", result: "done" }] }],
      nodes: [{ id: "start", type: "trigger.manual", position, config: {} }, { id: "call", type: "block.call", position: { x: 0, y: 160 }, config: { block: "fix" } }],
      edges: [{ id: "e1", from: "start", to: "call", when: "success" }],
    };
    const saved = await request.post("/api/workflows", { data: { definition } });
    expect(saved.status(), await saved.text()).toBe(201);
    const workflow = (await saved.json()) as { id: string; warnings: unknown };
    made.push(workflow.id);
    expect(workflow.warnings).toEqual([{ nodeId: "call__pick", name: AI, code: "AI_UNKNOWN" }]);
    await ready(page, `/workflows/${workflow.id}?preferences=aiPrograms`);
    await expect(page.getByTestId("workflow-warnings")).toHaveAttribute("data-count", "1");
    await page.getByTestId("ai-add").click();
    await page.locator("#ai-label").fill("E2E choice AI");
    await page.getByTestId("ai-program").click();
    await page.locator('[role="option"][data-value="claude"]').click();
    await page.getByTestId("ai-save").click();
    await expect(page.locator(`[data-testid=ai-row][data-ai="${AI}"]`)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-warnings")).toHaveCount(0);
    expect((await request.delete(`/api/ais/${AI}?confirm=true`)).ok()).toBe(true);
    await ready(page, `/workflows/${workflow.id}`);
    await page.getByTestId("workflow-warnings").click();
    await page.getByTestId("workflow-warnings-list").getByRole("button").click();
    await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  });
});
