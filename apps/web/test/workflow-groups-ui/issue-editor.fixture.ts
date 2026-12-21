import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
import { expect, type Locator, type Page } from "@playwright/test";
import { clipped } from "./looks";

export const screens = [[320, 568, "en"], [390, 844, "ko"], [820, 1180, "ko"], [1440, 900, "en"]] as const;

export async function choose(page: Page, id: string, name: string): Promise<void> {
  await page.locator("#" + id).click();
  await page.getByRole("option", { name, exact: true }).click();
}

export async function save(page: Page): Promise<WorkflowDefinition> {
  const raw = await page.evaluate(() => JSON.parse(JSON.stringify((window as unknown as { workflowEditor: { draft: unknown } }).workflowEditor.draft)));
  const parsed = parseWorkflow(raw);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

export async function measure(page: Page, region: Locator, touch: boolean): Promise<void> {
  const boxes = await region.locator("button:not([role=switch]), input:not([type=hidden]), textarea").evaluateAll((buttons) =>
    buttons.filter((element) => element.getClientRects().length > 0).map((element) => {
      const { width, height, left, right } = element.getBoundingClientRect();
      return { id: element.id || element.textContent, width, height, left, right };
    }));
  const width = page.viewportSize()!.width;
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.left, box.id ?? "").toBeGreaterThanOrEqual(-0.5);
    expect(box.width, box.id ?? "").toBeGreaterThanOrEqual(touch ? 44 : 24);
    expect(box.height, box.id ?? "").toBeGreaterThanOrEqual(touch ? 44 : 24);
    expect(box.right, box.id ?? "").toBeLessThanOrEqual(width + 0.5);
  }
  expect(await clipped(page, '[data-testid="workflow-stages"]')).toEqual([]);
}
