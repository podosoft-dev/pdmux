import type { WorkflowIssueRules } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { choose, measure, save, screens } from "./issue-editor.fixture";
import { shot } from "./looks";
import { word } from "./node-panel.fixture";

async function open(page: Page, look: string, issues?: WorkflowIssueRules): Promise<void> {
  await page.goto("/?part=all-settings&" + look);
  await expect(page.getByTestId("workflow-stages")).toBeVisible();
  await page.evaluate((issues) => {
    const editor = (window as unknown as { workflowEditor: { draft: object; connections: unknown; apply: (draft: object) => void } }).workflowEditor;
    editor.connections = ["jira", "github"].map((kind) => ({ kind, id: kind, name: kind }));
    if (issues) editor.apply({ ...editor.draft, issues });
  }, issues);
}

for (const [width, height, lang] of screens) {
  test(`[TC-PDWEB-562] name, link, save and reopen an issue stage at ${width}px`, async ({ browser }) => {
    const touch = width < 900;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const look = "lang=" + lang + (width === 390 ? "&dark" : "");
    const t = (key: string): string => word(lang, "issueEditor/" + key);
    await page.route("**/api/http-connections/**", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/jira/stage-values") && url.searchParams.get("project") === "OPS") {
        return route.fulfill({ json: { kind: "jira", statuses: [{ id: "12", name: "In review", issueTypes: ["Bug"] }, { id: "34", name: "Waiting", issueTypes: [] }] } });
      }
      if (url.pathname.endsWith("/github/stage-values") && url.search === "?project=org%2Frepo&owner=org&number=4") {
        return route.fulfill({ json: { kind: "github", labels: ["needs review"], fields: [{ id: 73, name: "Status", options: [{ id: "A1", name: "In review" }] }] } });
      }
      return route.fulfill({ status: 400, json: { success: false, error: { code: "INVALID_INPUT" } } });
    });
    await open(page, look);
    const region = page.getByTestId("workflow-stages");
    await measure(page, region, touch);
    await page.getByRole("button", { name: t("addName") }).click();
    await page.getByLabel(t("name"), { exact: true }).fill("watch");
    await region.getByRole("button", { name: t("addStage") }).click();
    await page.locator("#stage-0").fill("review");
    await page.locator("#stage-0-label").fill("Review");
    await page.locator("#stage-0-people").click();
    const load = region.getByRole("button", { name: t("load") });
    await page.locator("#tracker-scope").fill("UNKNOWN");
    await load.click();
    await expect(region.getByRole("alert")).toHaveText(t("failed"));
    await page.locator("#tracker-scope").fill("OPS");
    await load.click();
    await choose(page, "stage-0-jira", "In review · Bug");
    await choose(page, "stage-0-jira", "Waiting");
    await choose(page, "tracker-id", "github");
    await page.locator("#tracker-scope").fill("org/repo");
    await page.locator("#tracker-owner").fill("org");
    await page.locator("#tracker-number").fill("4");
    await load.click();
    await choose(page, "stage-0-github", t("open"));
    await choose(page, "stage-0-tag", "needs review");
    await expect(page.locator("#stage-0-option")).toHaveCount(0);
    expect((await save(page)).issues?.stages?.[0]?.github).toEqual({ state: "open", label: "needs review" });
    await choose(page, "stage-0-tag", t("noTag"));
    await choose(page, "stage-0-option", "Status · In review");
    const { issues } = await save(page);
    expect(issues).toEqual({ state: ["watch"], stages: [{ id: "review", label: "Review", peopleOnly: true, jira: { statuses: ["12", "34"] }, github: { state: "open", project: { owner: "org", number: 4, fieldId: 73, optionId: "A1" } } }] });
    await measure(page, region, touch);
    await page.locator("#stage-0-people").evaluate((item) => item.scrollIntoView({ block: "center" }));
    await shot(page, "issue-settings-" + width);
    await open(page, look, issues);
    await expect(page.locator("#stage-0-people")).toBeChecked();
    await expect(page.locator("#stage-0-label")).toHaveValue("Review");
    expect((await save(page)).issues).toEqual(issues);
    await page.close();
  });
}
