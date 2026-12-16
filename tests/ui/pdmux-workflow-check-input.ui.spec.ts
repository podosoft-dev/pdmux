import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The input conditions of a `session.check` rule in the editor: a row of two boxes per condition,
 * side by side on a wide screen and one above the other on a phone, with finger-sized targets.
 *
 * ⚠ EXCLUSIVE: the editor is there only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found.
 */

const definition = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 110 } },
    { id: "ask", type: "agent.prompt", config: { session: "pick", text: "Review the change at medium" }, position: { x: 0, y: 220 } },
    {
      id: "check",
      type: "session.check",
      config: {
        session: "pick",
        since: "ask",
        rules: [
          { id: "review", kind: "ran", tool: "Skill", input: [{ field: "skill", pattern: "^code-review$" }, { field: "args", pattern: "^(medium|high)\\b" }], afterLastChange: true },
          { id: "tests", kind: "ran", tool: "Bash", command: "^bun test" },
        ],
      },
      position: { x: 0, y: 330 },
    },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "ask", when: "success" },
    { id: "e3", from: "ask", to: "check", when: "success" },
  ],
});

async function withWorkflow(request: APIRequestContext, body: (workflowId: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`check-input-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await body(workflowId);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function openCheck(page: Page, workflowId: string): Promise<void> {
  await ready(page, `/workflows/${workflowId}`);
  await page.locator('[data-testid="workflow-node"][data-node-type="session.check"]').click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  await expect(page.getByTestId("workflow-check-rule")).toHaveCount(2);
}

/** The two boxes and the remove button of the first condition, and whether the panel scrolls sideways. */
async function measured(page: Page): Promise<{ field: DOMRect; pattern: DOMRect; remove: DOMRect; add: DOMRect; overflow: number }> {
  const rect = async (id: string): Promise<DOMRect> => page.getByTestId(id).first().evaluate((element) => element.getBoundingClientRect().toJSON() as DOMRect);
  return {
    field: await rect("workflow-check-rule-input-field"),
    pattern: await rect("workflow-check-rule-input-pattern"),
    remove: await rect("workflow-check-rule-input-remove"),
    add: await rect("workflow-check-rule-input-add"),
    overflow: await page.getByTestId("workflow-node-panel-body").evaluate((element) => element.scrollWidth - element.clientWidth),
  };
}

test.describe("wide", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("[TC-PDWEB-445] the conditions follow the tool: none for the shell, and gone when the tool becomes it", { tag: "@exclusive" }, async ({ page, request }) => {
    await withWorkflow(request, async (workflowId) => {
      await openCheck(page, workflowId);
      const [review, tests] = [page.getByTestId("workflow-check-rule").nth(0), page.getByTestId("workflow-check-rule").nth(1)];
      await expect(review.getByTestId("workflow-check-rule-input-row")).toHaveCount(2);
      await expect(review.getByTestId("workflow-check-rule-command")).toHaveCount(0);
      await expect(tests.getByTestId("workflow-check-rule-input")).toHaveCount(0);
      const box = await measured(page);
      expect(Math.abs(box.field.y - box.pattern.y)).toBeLessThanOrEqual(1);
      expect(box.pattern.x).toBeGreaterThan(box.field.x + box.field.width);
      expect(box.overflow).toBeLessThanOrEqual(0);

      for (let count = 3; count <= 4; count++) {
        await review.getByTestId("workflow-check-rule-input-add").click();
        await expect(review.getByTestId("workflow-check-rule-input-row")).toHaveCount(count);
      }
      await expect(review.getByTestId("workflow-check-rule-input-add")).toHaveCount(0);

      await review.getByTestId("workflow-check-rule-tool").fill("Bash");
      await expect(review.getByTestId("workflow-check-rule-input")).toHaveCount(0);
      await expect(review.getByTestId("workflow-check-rule-command")).toBeVisible();
      await review.getByTestId("workflow-check-rule-tool").fill("Skill");
      await expect(review.getByTestId("workflow-check-rule-input-row")).toHaveCount(0);
    });
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("[TC-PDWEB-446] on a phone a condition's boxes are one above the other, and everything pressed is 44px", { tag: "@exclusive" }, async ({ page, request }) => {
    await withWorkflow(request, async (workflowId) => {
      await openCheck(page, workflowId);
      // Measured before any screenshot: a full-page one drops the touch emulation.
      const box = await measured(page);
      expect(box.pattern.y).toBeGreaterThanOrEqual(box.field.y + box.field.height);
      expect(Math.abs(box.pattern.x - box.field.x)).toBeLessThanOrEqual(1);
      for (const target of [box.field, box.pattern, box.remove, box.add]) expect(target.height).toBeGreaterThanOrEqual(44);
      expect(box.remove.width).toBeGreaterThanOrEqual(44);
      expect(box.overflow).toBeLessThanOrEqual(0);
      await page.screenshot({ path: test.info().outputPath("check-input-390.png") });
    });
  });
});
