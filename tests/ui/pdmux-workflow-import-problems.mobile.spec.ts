import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The import dialog on a phone, with a document the server refuses: each problem is on a line of its own, whole, inside the dialog.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive. The import is refused, so nothing is saved.
 */

test("[TC-PDWEB-452] the problems of a refused import are listed inside the dialog at 390px, none of them cut", { tag: "@exclusive" }, async ({ page, request }) => {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const start = (index: number) => ({
      id: `a-step-id-with-no-space-to-break-${index}`,
      type: "agent.start",
      config: { program: "claude", session: "pick", permissionMode: "bypass" },
      position: { x: 0, y: 240 + index * 120 },
    });
    const definition = {
      schema: "pdmux.workflow/v1",
      name: `import-${Date.now()}`,
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 120 } },
        ...Array.from({ length: 10 }, (_, index) => start(index)),
      ],
      edges: [{ id: "e0", from: "start", to: "pick", when: "success" }, ...Array.from({ length: 10 }, (_, index) => ({ id: `e${index + 1}`, from: index === 0 ? "pick" : start(index - 1).id, to: start(index).id, when: "success" }))],
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, "/workflows");
    await page.getByTestId("workflow-import-open").click();
    const dialog = page.getByTestId("workflow-import");
    await dialog.locator("textarea").fill(JSON.stringify(definition));
    await page.getByTestId("workflow-import-submit").click();

    const list = page.getByTestId("workflow-import-problems");
    await expect(list.locator("li")).toHaveCount(8);
    await expect(list.locator("li").first()).toContainText("nodes[");
    const measured = await list.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const around = element.closest("[data-testid='workflow-import']")!.getBoundingClientRect();
      return { inside: box.left >= around.left && box.right <= around.right, cut: element.scrollWidth > element.clientWidth, lines: [...element.querySelectorAll("li")].every((line) => line.scrollWidth <= line.clientWidth) };
    });
    expect(measured).toEqual({ inside: true, cut: false, lines: true });
  } finally {
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
