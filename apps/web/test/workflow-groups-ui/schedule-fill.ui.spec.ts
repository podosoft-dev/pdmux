import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openIn, openNode, word } from "./node-panel.fixture";

/** The switch under a schedule that lets one firing fill the free places, at a desk and on a phone. */
const SIZES = [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }], ["small", { width: 320, height: 850 }]] as const;
const position = { x: 0, y: 0 };
const definition = {
  schema: WORKFLOW_SCHEMA, name: "Issue queue", inputs: [], concurrency: { maxRuns: 5 },
  nodes: [
    { id: "start", type: "trigger.schedule", config: { cron: "*/10 * * * *", timezone: "UTC" }, position },
    { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip: { held: "workflow" } }, position },
  ],
  edges: [{ id: "e", from: "start", to: "find", when: "success" }],
};

/** A picture of the switch where it comes to rest, not on its way. */
const still = (page: Page): Promise<unknown> => page.evaluate(async () => {
  await new Promise(requestAnimationFrame);
  await Promise.all(document.getAnimations().map((one) => one.finished.catch(() => null)));
});

for (const [size, viewport] of SIZES) for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDAUTO-775] turns on and off, and says why it cannot be used (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const ready = await openIn(page, definition, "start", `lang=${lang}`);
    const field = ready.locator('[data-field="fill"]');
    const toggle = field.getByRole("switch", { name: word(lang, "fields/fill") });
    await expect(toggle).not.toBeChecked();
    await expect(field).toContainText(word(lang, "fieldRules/fill"));
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(field.getByTestId("workflow-field-problem")).toHaveCount(0);
    await field.scrollIntoViewIfNeeded();
    await still(page);
    await shot(page, `schedule-fill-on-${size}-${lang}`);
    expect(await clipped(page, '[data-field="fill"]')).toEqual([]);
    await toggle.click();
    await expect(toggle).not.toBeChecked();

    const alone = (await openNode(page, "trigger.schedule", { look: `lang=${lang}` })).locator('[data-field="fill"]');
    await expect(alone.getByTestId("workflow-field-problem")).toHaveCount(0);
    await alone.getByRole("switch").click();
    await expect(alone.getByTestId("workflow-field-problem")).toHaveText([word(lang, "issues/SCHEDULE_FILL_NEEDS_LIMIT"), word(lang, "issues/SCHEDULE_FILL_NEEDS_FIND")]);
    await alone.scrollIntoViewIfNeeded();
    await still(page);
    await shot(page, `schedule-fill-missing-${size}-${lang}`);
    expect(await clipped(page, '[data-field="fill"]')).toEqual([]);
  });
}
