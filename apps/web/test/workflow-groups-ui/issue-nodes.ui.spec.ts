import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test } from "@playwright/test";
import { choose, measure, save, screens } from "./issue-editor.fixture";
import { clipped, shot } from "./looks";
import { openIn, word } from "./node-panel.fixture";

const tracker = { connection: "github", project: "acme/app" };
function definition(type: string, config: Record<string, unknown>) {
  const position = { x: 0, y: 0 };
  return {
    schema: WORKFLOW_SCHEMA, name: "Issue queue", inputs: [],
    issues: { state: ["watch", "lastJudged"], stages: [
      { id: "waiting", github: { state: "open" } }, { id: "review", label: "Review", github: { state: "open", label: "review" } },
      { id: "done", peopleOnly: true, github: { state: "closed" } },
    ] },
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, { id: "work", type, config, position }],
    edges: [{ id: "e1", from: "start", to: "work", when: "success" }],
  };
}

for (const [width, height, lang] of screens) {
  test(`[TC-PDWEB-564] [TC-PDAUTO-655] [TC-PDAUTO-660] reopen, filter and keep tries at ${width}px`, async ({ browser }) => {
    const touch = width < 900;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const look = "lang=" + lang + (width === 1440 ? "&dark" : "");
    const panel = await openIn(page, definition("issue.find", { ...tracker, skip: { held: "any", maxAttempts: 3 } }), "work", look);
    const field = (name: string) => panel.locator("#node-work-" + name);
    await field("skip-remember").click();
    await field("skip-attempts").fill("4");
    await field("state-0").click();
    await field("state-0-text").fill("yes");
    await field("state-1").click();
    await choose(page, "node-work-state-1-op", word(lang, "issueEditor/isNot"));
    await field("state-1-last").click();
    await field("stage-0").click();
    await field("assignee").fill("@none");
    await field("reopen-1").click();
    await field("reopen-minutes").fill("20");
    const saved = await save(page);
    expect(saved.nodes.find((node) => node.id === "work")?.config).toEqual({
      ...tracker, state: { watch: { is: "yes" }, lastJudged: { isNot: "@lastComment" } }, stage: ["waiting"],
      assignee: "@none", reopen: { stages: ["review"], quietMinutes: 20 }, skip: { held: "any", maxAttempts: 4, remember: "always" },
    });
    await openIn(page, saved, "work", look);
    for (const name of ["skip-remember", "state-1-last", "stage-0", "reopen-1"]) await expect(field(name)).toBeChecked();
    await expect(field("reopen-minutes")).toHaveValue("20");
    await measure(page, panel.getByTestId("issue-reopen"), touch);
    await field("reopen-minutes").evaluate((item) => item.scrollIntoView({ block: "center" }));
    await shot(page, "reopen-" + width);
    await measure(page, panel.getByTestId("issue-values"), touch);
    await field("state-1-op").evaluate((item) => item.scrollIntoView({ block: "center" }));
    await shot(page, "filter-" + width);
    await field("peek").click();
    await field("count").click();
    const config = (await save(page)).nodes.find((node) => node.id === "work")!.config;
    expect(config).toMatchObject({ count: true, peek: true, stage: ["waiting"] });
    expect(config).not.toHaveProperty("skip");
    expect(config).not.toHaveProperty("reopen");
    expect(await clipped(page)).toEqual([]);
    await page.close();
  });
}

test("[TC-PDAUTO-653] [TC-PDWEB-562] remember a value, clear another and move only between allowed stages", async ({ page }) => {
  const panel = await openIn(page, definition("subject.set", {}), "work");
  const field = (name: string) => panel.locator("#node-work-" + name);
  await field("values-0").click();
  await field("values-1").click();
  await field("values-1-text").fill("{{ subject.state.watch }}");
  const saved = await save(page);
  expect(saved.nodes.find((node) => node.id === "work")?.config.values).toEqual({ watch: "", lastJudged: "{{ subject.state.watch }}" });
  await openIn(page, saved, "work");
  await expect(field("values-0")).toBeChecked();
  await expect(field("values-1-text")).toHaveValue("{{ subject.state.watch }}");
  await shot(page, "remember");
  await openIn(page, definition("issue.move", { connection: "github" }), "work");
  await field("from-0").click();
  await field("to").click();
  await expect(page.getByRole("option")).toHaveText(["waiting", "Review (review)", "Use a template"]);
  await page.getByRole("option", { name: "Review (review)" }).click();
  await field("giveBack-0").click();
  await field("giveBack-2").click();
  await field("giveBack-1").scrollIntoViewIfNeeded();
  await shot(page, "move");
  expect((await save(page)).nodes.find((node) => node.id === "work")?.config).toEqual({
    connection: "github", from: ["waiting"], to: "review", giveBack: ["failed", "handed-over"],
  });
});

for (const [width, height, lang] of screens) {
  test(`[TC-PDAUTO-725] switch between a named stage and a destination template at ${width}px`, async ({ browser }) => {
    const touch = width < 900;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const look = "lang=" + lang + (width === 1440 ? "&dark" : "");
    const panel = await openIn(page, definition("issue.move", { connection: "github", to: "review" }), "work", look);
    const region = panel.getByTestId("issue-to");
    const input = region.locator("#node-work-to-template");
    await choose(page, "node-work-to", word(lang, "issueEditor/templateStage"));
    await input.fill("{{ subject.state.watch }}");
    const saved = await save(page);
    expect(saved.nodes.find((node) => node.id === "work")?.config.to).toBe("{{ subject.state.watch }}");
    await openIn(page, saved, "work", look);
    await expect(input).toHaveValue("{{ subject.state.watch }}");
    await input.evaluate((item) => item.scrollIntoView({ block: "center" }));
    await measure(page, region, touch);
    expect(await clipped(page, '[data-testid="issue-to"]')).toEqual([]);
    await shot(page, "destination-" + width);
    await choose(page, "node-work-to", "waiting");
    await expect(input).toHaveCount(0);
    expect((await save(page)).nodes.find((node) => node.id === "work")?.config.to).toBe("waiting");
    await page.close();
  });
}
