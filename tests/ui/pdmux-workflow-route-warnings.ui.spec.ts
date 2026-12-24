import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/** The editor warns of a command's outcomes without a line, as the save's answer does. */
const made: string[] = [];
test.afterEach(async ({ request }) => {
  for (const id of made.splice(0)) await request.delete(`/api/workflows/${id}`);
});

const node = (id: string, type: string, y: number, config: Record<string, unknown> = {}): Record<string, unknown> => ({ id, type, config, position: { x: 0, y } });

test("[TC-PDAUTO-886] the editor warns of an outcome without a line, opens its step and follows the draft", async ({ page, request }, testInfo) => {
  const definition = {
    schema: "pdmux.workflow/v1",
    name: `E2E routes ${Date.now()}`,
    inputs: [],
    nodes: [
      node("start", "trigger.manual", 0),
      node("probe", "host.exec", 160, {
        hostId: "11111111-1111-4111-8111-111111111111",
        command: "true",
        outcomes: [{ name: "gone", when: { exit: 0, match: "^GONE$" }, labels: { en: "missing" } }],
      }),
      node("yes", "delay", 320, { ms: 1_000 }),
    ],
    edges: [{ id: "e1", from: "start", to: "probe", when: "success" }, { id: "e2", from: "probe", to: "yes", when: "success" }],
  };
  const saved = await request.post("/api/workflows", { data: { definition } });
  expect(saved.status(), await saved.text()).toBe(201);
  const workflow = (await saved.json()) as { id: string; warnings: unknown };
  made.push(workflow.id);
  expect(workflow.warnings).toEqual([{ nodeId: "probe", name: "gone", code: "OUTCOME_FOLLOWS_SUCCESS" }]);

  await ready(page, `/workflows/${workflow.id}`);
  const chip = page.getByTestId("workflow-warnings");
  const list = page.getByTestId("workflow-warnings-list");
  await expect(chip).toHaveAttribute("data-count", "1");
  await chip.click();
  await expect(list).toContainText("No line leaves the outcome missing.");
  await page.screenshot({ path: testInfo.outputPath("follows-success.png") });
  await list.getByRole("button").click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();

  // The chip reads the draft: the success line is taken out and the outcome is given one, without a save.
  await page.getByTestId("workflow-more").click();
  await page.getByTestId("workflow-json-open").click();
  const text = page.getByTestId("workflow-json-text");
  await expect(text).toHaveValue(/"probe"/);
  const draft = JSON.parse(await text.inputValue()) as { edges: Array<Record<string, string>> };
  draft.edges = [...draft.edges.filter((edge) => edge.id !== "e2"), { id: "e3", from: "probe", to: "yes", when: "gone" }];
  await text.fill(JSON.stringify(draft));
  await page.getByTestId("workflow-json-apply").click();
  await expect(page.getByTestId("workflow-dirty")).toBeVisible();
  await expect(chip).toHaveAttribute("data-count", "1");
  await chip.click();
  await expect(list).toContainText("There is no success line.");
  await page.screenshot({ path: testInfo.outputPath("others-end.png") });

  // On a phone the sentence is read whole, inside the screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await ready(page, `/workflows/${workflow.id}`);
  await chip.click();
  await expect(list).toContainText("No line leaves the outcome missing.");
  const box = await list.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844).toBe(true);
  expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("phone.png") });
});
