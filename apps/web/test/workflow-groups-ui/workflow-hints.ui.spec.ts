import { parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { besides, expectBehind, expectBeside, expectLongTitleFits, hintOf, tall } from "../hint-looks";
import { ONE_AI } from "./ais.fixture";
import { clipped, shot } from "./looks";
import { openRun, succeeded } from "./run-rows.fixture";

/** What explains a workflow's settings, its trace, its templates and its run window stands behind a circled i; the rest stays. */
const en = english.workflows;
const { settings } = en;

const flow = parseWorkflow({
  schema: WORKFLOW_SCHEMA, name: "Clean", inputs: [{ key: "folder", label: "Folder", type: "text" }],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "probe", type: "host.exec", config: { hostId: "11111111-1111-4111-8111-111111111111", command: "echo", args: ["ready"] }, position: { x: 0, y: 100 } },
  ],
  edges: [{ id: "e0", from: "start", to: "probe", when: "success" }],
});
if (!flow.ok) throw new Error(JSON.stringify(flow.issues));
const { definition } = flow;

async function open(page: Page, query: string): Promise<void> {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/trace") return route.fulfill({ json: definition });
    if (path.endsWith("/trace")) return route.fulfill({ json: { trace: traceWorkflow({ definition, inputs: {}, inputsNotGiven: [] }) } });
    if (path === "/api/ais") return route.fulfill({ json: { ais: ONE_AI } });
    if (path === "/api/http-connections") return route.fulfill({ json: { connections: [{ id: "c1", name: "tracker", baseUrl: "https://api.github.com", origin: "https://api.github.com", kind: "github" }] } });
    return route.fulfill({ json: { runs: [], groups: [{ name: "release", workflows: [{ id: "w2", name: "Deploy", mode: "exclusive" }] }] } });
  });
  await page.goto(`/?${query}`);
}
async function dialog(page: Page, part: string): Promise<void> {
  await open(page, `part=${part}`);
  await page.getByTestId("open").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.waitForTimeout(250);
}
async function questions(page: Page, query = ""): Promise<void> {
  await open(page, `part=gallery${query}`);
  await page.locator('[data-testid="workflow-template"][data-template="githubIssues"]').click();
  await expect(page.getByTestId("template-connection")).toBeVisible();
}

test("[TC-PDWEB-508][TC-PDWEB-505] the settings explain behind a hint, and keep what may be typed and what is risked on the page", async ({ page }) => {
  await open(page, "part=all-settings");
  for (const [label, text] of [
    [settings.enabled, settings.enabledHelp], [settings.inputs, settings.inputsHelp], [settings.scope, settings.scopeHelp], [settings.defaults, settings.defaultsHelp],
    [settings.maxRuns, settings.maxRunsHelp], [settings.group, settings.groupHelp], [settings.groupMode, settings.groupModeHelp],
    [settings.onCancel, settings.onCancelHelp], [settings.pauseOn, settings.pauseOnHelp], [settings.layoutAuto, settings.layoutAutoHelp],
  ] as const) await expectBehind(page, page, label, text);
  for (const text of [settings.inputsFormat, settings.scopeEmpty, settings.maxRunsEmpty, settings.groupFormat, settings.groupWaitEmpty, settings.groupNoticeEmpty, settings.pauseOnRisk, settings.layoutAutoMoves, settings.requireStartApprovalWho]) await expect(page.getByText(text, { exact: true })).toBeVisible();
});

test("[TC-PDWEB-515] no group of the settings has more than three hints", async ({ page }) => {
  await open(page, "part=all-settings");
  const counts = await page.getByTestId("workflow-settings").locator("> section").evaluateAll((all) => all.map((one) => one.querySelectorAll("[data-testid=info-hint]").length));
  expect(counts).toEqual([1, 0, 0, 1, 1, 1, 3, 3, 0]);
});

test("[TC-PDWEB-512] a setting is read with what its hint explains and with what stays under it", async ({ page }) => {
  await open(page, "part=all-settings");
  await expect(page.locator("#workflow-enabled")).toHaveAccessibleDescription(settings.enabledHelp);
  await expect(page.locator("#workflow-max-runs")).toHaveAccessibleDescription(`${settings.maxRunsHelp} ${settings.maxRunsEmpty}`);
  await expect(page.locator("#workflow-lock-group")).toHaveAccessibleDescription(`${settings.groupHelp} ${settings.groupFormat}`);
  await expect(page.locator("#workflow-lock-mode")).toHaveAccessibleDescription(settings.groupModeHelp);
  await expect(page.locator("#workflow-lock-wait")).toHaveAccessibleDescription(settings.groupWaitEmpty);
  await expect(page.locator("#workflow-on-cancel")).toHaveAccessibleDescription(settings.onCancelHelp);
  await expect(page.locator("#workflow-layout-auto")).toHaveAccessibleDescription(`${settings.layoutAutoMoves} ${settings.layoutAutoHelp}`);
  await expect(page.getByRole("group", { name: settings.pauseOn, exact: true })).toHaveAccessibleDescription(`${settings.pauseOnHelp} ${settings.pauseOnRisk}`);
});

test("[TC-PDWEB-540] to interrupt the coding CLI on a cancel is said on the page once it is chosen, and not before", async ({ page }) => {
  await open(page, "part=all-settings");
  const line = page.getByTestId("workflow-settings-on-cancel-interrupts");
  await expect(line).toHaveCount(0);
  await page.locator("#workflow-on-cancel").click();
  await page.getByRole("option", { name: settings.onCancelValues.interrupt, exact: true }).click();
  await expect(line).toHaveText(settings.onCancelInterrupts);
  await expect(page.locator("#workflow-on-cancel")).toHaveAccessibleDescription(`${settings.onCancelInterrupts} ${settings.onCancelHelp}`);
  await shot(page, "settings-on-cancel-1440-en");
});

test("[TC-PDWEB-508] who may only read the settings can still open every hint", async ({ page }) => {
  await open(page, "part=all-settings&reader");
  await expect(page.locator("#workflow-max-runs")).toBeDisabled();
  expect(await page.getByTestId("info-hint").evaluateAll((all) => all.filter((one) => one.matches(":disabled")).length)).toBe(0);
  await expectBehind(page, page, settings.pauseOn, settings.pauseOnHelp);
});

test("[TC-PDWEB-508][TC-PDWEB-505] the trace explains behind a hint, and what is wrong with a field stands at it", async ({ page }) => {
  await open(page, "part=trace");
  const { trace } = en;
  for (const [label, text] of [[trace.pickLabel, trace.pickHint], [trace.outputsLabel, trace.outputsHint], [trace.triggerLabel, trace.triggerHint]] as const) await expectBehind(page, page, label, text);
  await expect(page.getByTestId("workflow-trace-inputs-note")).toHaveText(trace.inputsHint);
  await expect(page.getByText(trace.patternsHint)).toBeVisible();
  const trigger = page.getByTestId("workflow-trace-trigger-json");
  await expect(trigger).toHaveAccessibleDescription(trace.triggerHint);
  await trigger.fill("[1]");
  await expect(page.getByTestId("workflow-trace-trigger-note")).toHaveText(trace.triggerBad);
  await expect(page.getByTestId("workflow-trace-trigger-note")).toHaveClass(/text-status-danger/);
  await expect(trigger).toHaveAccessibleDescription(`${trace.triggerHint} ${trace.triggerBad}`);
  await trigger.fill("");
  await expect(page.getByTestId("workflow-trace-trigger-note")).toHaveCount(0);
  await page.getByTestId("workflow-trace-inputs-json").fill("{nope");
  await expect(page.getByTestId("workflow-trace-inputs-note")).toHaveText(trace.inputsBad);
  await expect(page.getByTestId("workflow-trace-inputs-json")).toHaveAccessibleDescription(trace.inputsBad);
  await page.getByTestId("workflow-trace-inputs-json").fill("");
  await page.getByTestId("workflow-trace-output-add").click();
  await expect(page.getByTestId("workflow-trace-outputs-note")).toHaveText(trace.outputsBad);
  await page.getByTestId("workflow-trace-output-remove").click();
  await page.getByTestId("workflow-trace-run-button").click();
  // The step nobody gave an output for is marked where it stands; what an assumption is, and what no trace can tell, is behind the hint.
  await expect(page.locator('[data-testid="workflow-trace-visit"][data-source="assumed"]')).toContainText(trace.source.assumed);
  await hintOf(page, trace.visitsTitle).click();
  await expect(page.getByTestId("info-hint-content").locator("span.block")).toHaveText([trace.premise, trace.cannot]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workflow-trace-path").getByText(trace.premise)).toHaveCount(0);
});

test("[TC-PDWEB-508][TC-PDWEB-515] a template's questions explain behind three hints, and keep what may be typed on the page", async ({ page }) => {
  await questions(page);
  const { gallery } = en;
  const window = page.getByRole("dialog", { name: en.templates.githubIssues.title, exact: true });
  await expect(window).toHaveAccessibleDescription(en.templates.githubIssues.description);
  await expect(window.getByTestId("info-hint")).toHaveCount(3);
  await expectBehind(page, window, en.templates.githubIssues.title, en.templates.githubIssues.description);
  for (const [runs, stays] of [["alone", gallery.labelHelpAlone], ["asks", gallery.labelEmpty]] as const) {
    await page.locator(`[data-testid="template-runs-choice"][data-runs="${runs}"]`).click();
    await expect(page.locator("#template-label-help")).toHaveText(stays);
    await expect(page.locator("#template-label")).toHaveAccessibleDescription(`${stays} ${gallery.labelHelp}`);
    await expectBehind(page, window, gallery.label, gallery.labelHelp);
  }
  await expect(window.getByText(gallery.progressHelp)).toBeVisible();
  await page.locator("#template-project").fill("not a repository");
  await page.getByTestId("template-create").click();
  await expect(page.getByTestId("template-problem")).toHaveText(gallery.problems.repo);
});

test("[TC-PDWEB-508] the list of templates keeps the line people choose by, and opens on a template, not on the hint", async ({ page }) => {
  await open(page, "part=gallery");
  const window = page.getByRole("dialog", { name: en.gallery.title, exact: true });
  await expect(window).toHaveAccessibleDescription(en.gallery.description);
  await expect(page.getByTestId("workflow-template").first()).toBeFocused();
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
  await expect(window.getByTestId("info-hint")).toHaveCount(2);
  await expectBehind(page, window, en.gallery.title, en.gallery.description);
  await expectBehind(page, window, en.gallery.ai, en.gallery.aiAbout);
  for (const card of await page.getByTestId("workflow-template").all()) {
    const id = (await card.getAttribute("data-template")) as keyof typeof en.templates;
    await expect(card).toContainText((en.templates[id] as { description: string }).description);
  }
});

test("[TC-PDWEB-508][TC-PDWEB-512] the run window opens on its first field, and its switches are read with what their hints say", async ({ page }) => {
  await dialog(page, "run-dialog");
  await expect(page.locator("#run-target")).toBeFocused();
  await expectBehind(page, page, en.dryRun.switch, en.dryRun.switchHint);
  const dry = page.getByTestId("workflow-run-dry-switch");
  await expect(dry).toHaveAccessibleDescription(en.dryRun.switchHint);
  await dry.click();
  await expect(page.getByTestId("workflow-run-dry-real")).toHaveText(en.dryRun.stillReal);
  await expectBehind(page, page, en.dryRun.filesSwitch, en.dryRun.filesHint);
  await page.getByTestId("workflow-run-dry-files-switch").click();
  await expect(dry).toHaveAccessibleDescription(en.dryRun.switchHintFiles);
  await shot(page, "run-dialog");
  // With no input to fill in, the switch is the first field and not the hint before it.
  await open(page, "part=run-dialog&bare");
  await page.getByTestId("open").click();
  await expect(dry).toBeFocused();
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
});

test("[TC-PDWEB-508][TC-PDWEB-512] the document's window explains behind its title, and the import window needs no explaining", async ({ page }) => {
  await dialog(page, "json");
  await expect(page.getByTestId("workflow-json-text")).toBeFocused();
  await expect(page.getByRole("dialog", { name: en.json.title, exact: true })).toHaveAccessibleDescription(en.json.description);
  await expectBehind(page, page, en.json.title, en.json.description);
  await shot(page, "json-dialog");
  await dialog(page, "import");
  await expect(page.getByRole("dialog")).toHaveAccessibleDescription(en.importDialog.description);
  await expect(page.getByTestId("info-hint")).toHaveCount(0);
  await expect(page.getByTestId("workflow-import-saved-off")).toBeVisible();
  await shot(page, "import-dialog");
});

for (const { name, width, height, query } of [
  { name: "1440-en", width: 1440, height: 900, query: "" }, { name: "1440-ko-dark", width: 1440, height: 900, query: "&lang=ko&dark" },
  { name: "390-ko", width: 390, height: 844, query: "&lang=ko" }, { name: "390-en-dark", width: 390, height: 844, query: "&dark" }, { name: "320-en", width: 320, height: 568, query: "" }, { name: "320-ko", width: 320, height: 568, query: "&lang=ko" },
]) {
  const touch = width < 600;
  test.describe(name, () => {
    test.use({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
    test(`[TC-PDWEB-513] the hints stand beside their labels and push nothing out, ${name}`, async ({ page }) => {
      await open(page, `part=all-settings${query}`);
      // What the bypass folds away is measured open: a closed fold has no height.
      await page.getByTestId("workflow-settings-bypass-details").click();
      await expectBeside(page, '[data-testid="workflow-settings"]', { touch, count: 10 });
      expect(await clipped(page)).toEqual([]);
      await page.getByTestId("part").evaluate((part) => { part.style.height = "auto"; });
      await tall(page);
      await expectBeside(page, '[data-testid="workflow-settings"]', { touch, count: 10 });
      await shot(page, `all-settings-${name}`);
      await page.setViewportSize({ width, height });

      await open(page, `part=trace${query}`);
      await page.getByTestId("workflow-trace-run-button").click();
      await expect(page.getByTestId("workflow-trace-path")).toBeVisible();
      await expectBeside(page, '[data-testid="workflow-trace-outputs"]', { touch, count: 1 });
      const form = await besides(page, '[data-testid="workflow-trace-panel"]');
      expect(form.filter((one) => one.covers.length > 0)).toEqual([]);
      expect(await clipped(page)).toEqual([]);
      await page.getByTestId("workflow-trace-body").evaluate((body) => body.scrollTo(0, 0));
      await shot(page, `trace-form-${name}`);
      await page.getByTestId("workflow-trace-path").scrollIntoViewIfNeeded();
      await shot(page, `trace-path-${name}`);

      await questions(page, query);
      await expectBeside(page, '[data-testid="workflow-gallery"]', { touch, count: 3 });
      expect(await clipped(page, '[data-testid="workflow-gallery"]')).toEqual([]);
      await shot(page, `questions-${name}`);
      await page.locator("#template-label").scrollIntoViewIfNeeded();
      await shot(page, `questions-label-${name}`);

      if (width === 320) {
        // Opened again, for nothing to be scrolled under the header.
        await questions(page, query);
        await expectLongTitleFits(page, '[data-testid="workflow-gallery"]');
        await open(page, `part=json${query}`);
        await page.getByTestId("open").click();
        await page.waitForTimeout(250);
        await expectLongTitleFits(page, '[data-testid="workflow-json"]');
      }
      await open(page, `part=run-dialog${query}`);
      await page.getByTestId("open").click();
      await page.getByTestId("workflow-run-dry-switch").click();
      await page.waitForTimeout(250);
      await expectBeside(page, '[data-testid="workflow-run-dialog"]', { touch, count: 2 });
      expect(await clipped(page, '[data-testid="workflow-run-dialog"]')).toEqual([]);
      await shot(page, `run-dialog-${name}`);
    });
  });
}

test("[TC-PDWEB-508][TC-PDWEB-512] a session's window explains behind its name, and says on the page what typing does to the run", async ({ page }) => {
  const label = en.session.label.replace("{session}", "wf-answer-an-alert-01").replace("{host}", "build-agent-07.example.test");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await open(page, "part=session");
    await page.getByTestId("workflow-session-view").click();
    const window = page.getByRole("dialog", { name: label, exact: true });
    await expect(window).toHaveAccessibleDescription(`${en.session.dialogHelp} ${en.session.dialogTyping}`);
    await expect(hintOf(window, label)).not.toBeFocused();
    await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
    await expect(window.getByText(en.session.dialogTyping)).toBeVisible();
    await page.waitForTimeout(250);
    await expectBeside(page, '[data-testid="workflow-session-dialog"]', { count: 1 });
    await shot(page, `session-${width}`);
    await expectBehind(page, window, label, en.session.dialogHelp);
  }
});

test("[TC-PDWEB-508][TC-PDWEB-513] a run says what its word means behind a hint in its header", async ({ page }) => {
  for (const { width, height, run, word, help } of [
    { width: 1440, height: 900, run: { dryRun: true }, word: en.dryRun.word, help: en.dryRun.wordHint },
    { width: 390, height: 844, run: { dryRun: true, onlyNodeId: "last" }, word: en.nodeRun.word, help: en.nodeRun.wordHint },
  ]) {
    await page.setViewportSize({ width, height });
    await openRun(page, "lang=en", { ...succeeded(), ...run });
    const header = page.getByTestId("workflow-run-header");
    await expect(header.getByText(word, { exact: true })).toBeVisible();
    await expect(page.locator(`[title="${help}"]`)).toHaveCount(0);
    expect((await besides(page, '[data-testid="workflow-run-header"]')).filter((one) => one.covers.length > 0 || one.gap > 8 || one.off > 3 || one.right > width)).toEqual([]);
    await shot(page, `run-word-${width}`);
    await expectBehind(page, header, word, help);
  }
});

test("[TC-PDWEB-508] the two languages say the same things behind the hints", () => {
  for (const [one, two] of [[en.settings, korean.workflows.settings], [en.trace, korean.workflows.trace], [en.gallery, korean.workflows.gallery]] as const) expect(Object.keys(one).sort()).toEqual(Object.keys(two).sort());
});
