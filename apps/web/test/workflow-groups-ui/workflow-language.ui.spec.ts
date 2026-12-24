import { WORKFLOW_NODE_TYPES } from "@pdmux/core";
import { expect, test } from "@playwright/test";
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { FULL, openNode } from "./node-panel.fixture";

test("[TC-PDWEB-583] Korean controls across all workflow node panels use display labels", async ({ page }) => {
  const untranslated: string[] = [];
  for (const shape of new Set([...Object.keys(WORKFLOW_NODE_TYPES), ...Object.keys(FULL)])) {
    const panel = await openNode(page, shape, { look: "lang=ko" });
    // Only product-owned labels, never the content of a workflow, a command, or a person's answers.
    const words = await panel.locator('label[id^="node-"][id$="-label"], [data-testid="workflow-field-section"]').allTextContents();
    for (const word of words) {
      if (!/\p{Script=Hangul}/u.test(word) && !/^(AI|ID|URL|JSON)\s*\*?$/.test(word.trim())) untranslated.push(`${shape}: ${word}`);
    }
  }
  expect(untranslated).toEqual([]);

  const panel = await openNode(page, "agent.start", { look: "lang=ko", config: { program: "claude", effort: "high" } });
  const effort = panel.getByTestId("workflow-field-effort");
  await expect(effort).toHaveText(korean.workflows.values.effort.high);
  await effort.click();
  await page.getByRole("option", { name: korean.workflows.values.effort.low, exact: true }).click();
  await expect(effort).toHaveText(korean.workflows.values.effort.low);
});
