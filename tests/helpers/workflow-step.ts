import { expect, type Locator, type Page } from "@playwright/test";

/** A step's line in a run's timeline. A step of a repeat group has one line for each pass. */
export function stepLine(page: Page, nodeId: string): Locator {
  return page.locator(`[data-testid="workflow-timeline-entry"][data-node-id="${nodeId}"]`);
}

/**
 * Opens a step's line and returns its detail, which is drawn under that line.
 *
 * ⚠ A PRESS ON AN OPEN LINE CLOSES IT, and a run that ended on a failure opens with the line of the step that stopped
 * it already open. So the line is pressed only while it is closed.
 */
export async function openStepLine(page: Page, nodeId: string, options: { timeout?: number } = {}): Promise<Locator> {
  const line = stepLine(page, nodeId);
  await expect(line).toBeVisible(options);
  if ((await line.getAttribute("aria-expanded")) !== "true") await line.click();
  return expectOpenStep(page, nodeId);
}

/** The one open line is this step's, with its detail under it. */
export async function expectOpenStep(page: Page, nodeId: string): Promise<Locator> {
  await expect(stepLine(page, nodeId)).toHaveAttribute("aria-expanded", "true");
  const detail = page.getByTestId("workflow-timeline-open").getByTestId("workflow-step-detail");
  await expect(detail).toHaveAttribute("data-node-id", nodeId);
  return detail;
}

/**
 * Picks a node the run has not reached. It has no line: its buttons open in a panel under the graph.
 *
 * ⚠ A second press on the same node closes that panel, so the node is pressed only while the panel is not its own.
 */
export async function pickStepAhead(page: Page, nodeId: string): Promise<Locator> {
  const panel = page.locator(`[data-testid="workflow-run-ahead"][data-node-id="${nodeId}"]`);
  if ((await panel.count()) === 0) await page.locator(`[data-testid="workflow-node"][data-node-id="${nodeId}"]`).click();
  await expect(panel).toBeVisible();
  return panel;
}
