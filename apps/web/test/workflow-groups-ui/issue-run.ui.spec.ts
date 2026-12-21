import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openRun, step, succeeded } from "./run-rows.fixture";
import { word } from "./node-panel.fixture";

for (const [width, height, lang] of [[320, 568, "en"], [390, 844, "ko"], [1440, 900, "en"]] as const) {
  test(`[TC-PDWEB-564] a new comment is readable on a reopened run at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA, name: "Review", inputs: [], issues: { stages: [{ id: "review", github: { state: "open" } }] },
      nodes: [{ id: "start", type: "trigger.manual", config: {} },
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip: { held: "any" }, reopen: { stages: ["review"], quietMinutes: 10 } } }],
      edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const body = "<b>Check this again</b>\n" + "x".repeat(72);
    const output = { found: true, key: "acme/app#42", stage: "review", reopened: true, newCommentCount: 1,
      newComments: [{ id: "33", author: "Reviewer", authorId: "5", createdAt: "2026-12-16T03:00:00Z", body, bodyTruncated: false }] };
    const steps = [step("s-start", "start", 0, 1, { nodeType: "trigger.manual", output: null }), step("s-find", "find", 2, 2, { nodeType: "issue.find", output })];
    await openRun(page, "lang=" + lang, { ...succeeded(), steps, definition: parsed.definition }, parsed.definition);
    const entry = page.locator('[data-step-id="s-find"]');
    const summary = word(lang, "issueEditor/reopened").replace("{count}", "1");
    await expect(entry).toContainText(summary);
    if (!(await entry.getByTestId("workflow-issue-result").count())) await entry.getByTestId("workflow-timeline-entry").click();
    const result = entry.getByTestId("workflow-issue-result");
    await expect(result).toContainText(summary);
    await expect(result).toContainText("Reviewer");
    await expect(result).toContainText(body);
    expect(await clipped(page, '[data-testid="workflow-issue-result"]')).toEqual([]);
    expect((await result.boundingBox())!.width).toBeGreaterThan(100);
    await result.evaluate((item) => item.scrollIntoView({ block: "center" }));
    await shot(page, "comments-" + width);
  });
}
