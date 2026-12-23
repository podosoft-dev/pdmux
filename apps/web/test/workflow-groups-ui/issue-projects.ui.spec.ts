import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { word, type Lang } from "./node-panel.fixture";
import { openRun, step, succeeded } from "./run-rows.fixture";

/** The list of repositories of an `issue.find`, in the editor's own page. The backend below refuses what the real one does: it runs the same parser. */

type Row = Record<string, unknown>;
type Config = Record<string, unknown>;
const at = { x: 0, y: 0 };
const definitionOf = (config: Config) => ({
  schema: WORKFLOW_SCHEMA, name: "Round", inputs: [],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "find", type: "issue.find", config, position: { x: 0, y: 140 } }],
  edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
});
const w = (lang: Lang, key: string): string => word(lang, `issueProjects/${key}`);
const LONG = `${"o".repeat(39)}/${"a-very-long-repository-name-".repeat(4).slice(0, 100)}`;
const FOUR: Row[] = [
  { project: "acme/app", base: "main", check: "bun run check" },
  { project: "acme/site", base: "main", check: "npm test", land: "pr" },
  { project: "acme/billing", base: "main", check: "npm test" },
  { project: "acme/old", base: "master", enabled: false },
];
const FIFTY: Row[] = Array.from({ length: 50 }, (_, index) => ({ project: index === 3 ? LONG : `acme/service-${index + 1}`, base: "main", ...(index % 2 ? { check: "make test" } : {}), ...(index % 5 ? {} : { enabled: false }) }));

interface Look { lang?: Lang; dark?: boolean; width?: number; height?: number; readOnly?: boolean; errors?: unknown[]; kind?: "github" | "jira" }
interface Open { page: Page; panel: Locator; saved: () => Config | null; asked: () => string[] }

async function open(browser: Browser, config: Config, { lang = "en", dark = false, width = 1280, height = 900, readOnly = false, errors, kind = "github" }: Look = {}): Promise<Open> {
  const touch = width < 900;
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch, timezoneId: "UTC" });
  let kept: Config | null = null;
  const asked: string[] = [];
  const workflow = { id: "w1", ownerId: readOnly ? "someone" : "owner", currentVersion: 1, name: "Round", enabled: true, definition: definitionOf(config) };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/test/editor-page") {
      const connection = { id: "c1", name: "tracker", baseUrl: "https://tracker.example.test", origin: "https://tracker.example.test", methods: ["GET", "POST"], headerNames: [], internal: false, kind };
      return route.fulfill({ json: { user: { id: "owner" }, hosts: [], canManage: false, connections: [connection], programs: null, workflow } });
    }
    asked.push(`${route.request().method()} ${url.pathname}`);
    if (url.pathname === "/api/workflows/runs") return route.fulfill({ json: { runs: errors ? [{ id: "r1" }] : [], quietHidden: 0 } });
    if (url.pathname === "/api/workflows/runs/r1") {
      return route.fulfill({ json: { run: { id: "r1", steps: [{ id: "s1", nodeId: "find", nodeType: "issue.find", status: "succeeded", finishedAt: "2026-12-20T15:30:00.000Z", output: { found: false, projectErrors: errors } }] } } });
    }
    if (route.request().method() === "PUT" && url.pathname === "/api/workflows/w1") {
      const parsed = parseWorkflow((route.request().postDataJSON() as { definition: unknown }).definition);
      if (!parsed.ok) return route.fulfill({ status: 400, json: { success: false, error: { code: "WORKFLOW_INVALID", details: parsed.issues } } });
      kept = parsed.definition.nodes.find((node) => node.id === "find")!.config;
      return route.fulfill({ json: { ...workflow, currentVersion: 2, definition: parsed.definition } });
    }
    return route.fulfill({ json: { workflows: [], members: [] } });
  });
  await page.goto(`/?part=editor-page&lang=${lang}${dark ? "&dark" : ""}`);
  if (dark) await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.locator('[data-testid="workflow-node"][data-node-type="issue.find"]').click();
  const panel = page.getByTestId("workflow-node-panel");
  await expect(panel).toBeVisible();
  return { page, panel, saved: () => kept, asked: () => asked };
}

const row = (panel: Locator, project: string): Locator => panel.locator(`[data-testid="workflow-project-row"][data-project="${project}"]`);
const opener = (at: Locator): Locator => at.getByTestId("workflow-project-open");

/** Every colour and chevron has finished changing. */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((one) => one.effect?.getTiming().iterations !== Infinity).map((one) => one.finished)));
}

async function save(page: Page): Promise<void> {
  await page.getByTestId("workflow-node-panel-apply").click();
  const sent = page.waitForResponse((response) => response.request().method() === "PUT");
  await page.getByTestId("workflow-save").click();
  expect((await sent).status()).toBe(200);
}
async function lands(page: Page, panel: Locator, name: string): Promise<void> {
  await panel.getByTestId("workflow-project-land").click();
  await page.getByRole("option", { name, exact: true }).click();
}

test("[TC-PDWEB-575] one becomes several, a row is added, changed, switched off and removed, and the save has just that", async ({ browser }) => {
  const { page, panel, saved } = await open(browser, { connection: "tracker", project: "acme/app", labels: ["ready"] });
  // Opening the step has changed nothing, and there is nothing to save.
  await expect(panel.locator('[data-field="project"] input')).toHaveValue("acme/app");
  await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
  await panel.getByTestId("workflow-projects-several").click();
  await expect(panel.locator('[data-field="project"]')).toHaveCount(0);
  await expect(row(panel, "acme/app").getByTestId("workflow-project-lands")).toHaveText(w("en", "landPr"));

  // There and back is no change.
  await panel.getByTestId("workflow-projects-one").click();
  await expect(panel.locator('[data-field="project"] input')).toHaveValue("acme/app");
  await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
  await panel.getByTestId("workflow-projects-several").click();

  for (const name of ["acme/site", "acme/gone", "acme/old"]) {
    await panel.getByTestId("workflow-project-add").click();
    await expect(panel.getByTestId("workflow-project-name-box")).toBeFocused();
    await page.keyboard.type(name);
  }
  await panel.getByTestId("workflow-project-base").fill("master");
  await row(panel, "acme/old").getByRole("switch").click();
  await opener(row(panel, "acme/gone")).click();
  await panel.getByTestId("workflow-project-remove").click();
  await expect(row(panel, "acme/gone")).toHaveCount(0);
  await expect(panel.getByTestId("workflow-project-add")).toBeFocused();
  await opener(row(panel, "acme/site")).click();
  await panel.getByTestId("workflow-project-check").fill("npm ci\nnpm test");
  await expect(panel.getByTestId("workflow-projects-count")).toHaveText("On: 2 of 3");
  await save(page);
  expect(saved()).toEqual({ connection: "tracker", labels: ["ready"], projects: [{ project: "acme/app", base: "main" }, { project: "acme/site", base: "main", check: "npm ci\nnpm test" }, { project: "acme/old", base: "master", enabled: false }] });
});

test("[TC-PDWEB-575] back to one says what leaves the list, and choosing several again brings it back", async ({ browser }) => {
  const { page, panel, saved } = await open(browser, { connection: "tracker", projects: FOUR });
  await panel.getByTestId("workflow-projects-one").click();
  await expect(panel.getByTestId("workflow-projects-dropped")).toContainText("(3)");
  await expect(panel.getByTestId("workflow-projects-one")).toBeChecked();
  await expect(panel.getByTestId("workflow-projects-several")).not.toBeChecked();
  // Pressing the chosen one again leaves it chosen.
  await panel.getByTestId("workflow-projects-one").click();
  await expect(panel.getByTestId("workflow-projects-one")).toBeChecked();
  await panel.getByTestId("workflow-projects-several").click();
  await expect(panel.getByTestId("workflow-project-row")).toHaveCount(4);
  await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
  await panel.getByTestId("workflow-projects-one").click();
  await save(page);
  expect(saved()).toEqual({ connection: "tracker", project: "acme/app" });
});

test("[TC-PDWEB-575] who may not edit reads every row and changes none", async ({ browser }) => {
  const { page, panel } = await open(browser, { connection: "tracker", projects: FOUR }, { readOnly: true });
  await opener(row(panel, "acme/site")).click();
  await expect(panel.getByTestId("workflow-project-check")).toHaveValue("npm test");
  for (const box of ["workflow-project-name-box", "workflow-project-base", "workflow-project-check", "workflow-project-land", "workflow-projects-one"]) await expect(panel.getByTestId(box)).toBeDisabled();
  for (const one of await panel.getByTestId("workflow-project-on").all()) await expect(one).toBeDisabled();
  await expect(panel.getByTestId("workflow-project-add")).toHaveCount(0);
  await expect(panel.getByTestId("workflow-project-remove")).toHaveCount(0);
  await shot(page, "read-only-1280");
});

test("[TC-PDWEB-576] an empty list, a repository twice and a name that is none are said, and nothing can be saved", async ({ browser }) => {
  const { page, panel, saved } = await open(browser, { connection: "tracker", projects: [FOUR[0]] }, { lang: "ko" });
  const blocked = async (): Promise<void> => {
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    await expect(page.getByTestId("workflow-save")).toBeDisabled();
  };
  await opener(row(panel, "acme/app")).click();
  await panel.getByTestId("workflow-project-remove").click();
  await expect(panel.locator('[data-field="projects"]').getByTestId("workflow-field-problem")).toHaveText(word("ko", "issues/ISSUE_PROJECTS_EMPTY"));
  await blocked();

  await panel.getByTestId("workflow-project-add").click();
  const problem = panel.getByTestId("workflow-project-problem");
  await expect(problem).toHaveText(w("ko", "wrong/project"));
  await expect(panel.getByTestId("workflow-project-name-box")).toHaveAccessibleDescription(w("ko", "wrong/project"));
  await blocked();
  await page.keyboard.type("acme/app");
  await expect(problem).toHaveCount(0);

  await panel.getByTestId("workflow-project-add").click();
  await page.keyboard.type("ACME/app");
  await expect(problem).toHaveText(word("ko", "issues/ISSUE_PROJECT_DUPLICATE"));
  await blocked();
  // Closed, the row still says it.
  await opener(row(panel, "ACME/app")).click();
  await expect(panel.getByTestId("workflow-project-boxes")).toHaveCount(0);
  await expect(row(panel, "ACME/app")).toContainText(word("ko", "issues/ISSUE_PROJECT_DUPLICATE"));
  await opener(row(panel, "ACME/app")).click();
  await panel.getByTestId("workflow-project-name-box").fill("acme/site");
  await panel.getByTestId("workflow-project-base").fill("");
  await expect(problem).toHaveText(w("ko", "wrong/baseMissing"));
  await blocked();
  expect(await panel.textContent()).not.toMatch(/ISSUE_|FIELD_/);
  expect(saved()).toBeNull();
  await panel.getByTestId("workflow-project-base").fill("dev");
  await save(page);
  expect(saved()!.projects).toEqual([{ project: "acme/app", base: "main" }, { project: "acme/site", base: "dev" }]);
});

test("[TC-PDWEB-576] with every repository off it says that no issue is looked for, and can be saved", async ({ browser }) => {
  const { page, panel, saved } = await open(browser, { connection: "tracker", projects: [FOUR[0]] });
  await row(panel, "acme/app").getByRole("switch").click();
  await expect(panel.getByTestId("workflow-projects-count")).toHaveText(w("en", "noneOn"));
  await save(page);
  expect(saved()!.projects).toEqual([{ ...FOUR[0], enabled: false }]);
});

test("[TC-PDWEB-577] an emptied check leaves only a pull request, and a chosen pull request stays when the check changes", async ({ browser }) => {
  const { page, panel, saved } = await open(browser, { connection: "tracker", projects: [{ ...FOUR[0], land: "base" }] });
  await opener(row(panel, "acme/app")).click();
  const land = panel.getByTestId("workflow-project-land");
  const check = panel.getByTestId("workflow-project-check");
  await expect(land).toHaveText(w("en", "landBase"));
  await check.fill("");
  await expect(land).toHaveText(w("en", "landPr"));
  await expect(panel.getByTestId("workflow-project-land-why")).toHaveText(w("en", "checkFollows"));
  await land.click();
  await expect(page.getByRole("option", { name: w("en", "landBase") })).toHaveAttribute("data-disabled", "");
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  await check.fill("make");
  await expect(land).toHaveText(w("en", "landBase"));
  await expect(panel.getByTestId("workflow-project-land-why")).toHaveCount(0);

  await lands(page, panel, w("en", "landPr"));
  await check.fill("make test");
  await expect(land).toHaveText(w("en", "landPr"));
  await check.fill("");
  await expect(panel.getByTestId("workflow-project-land-why")).toHaveText(w("en", "checkNeeded"));
  await check.fill("make all");
  await expect(land).toHaveText(w("en", "landPr"));
  await save(page);
  expect(saved()!.projects).toEqual([{ project: "acme/app", base: "main", check: "make all", land: "pr" }]);
});

const DENIED = { project: "acme/billing", code: "ISSUE_TRACKER_DENIED", status: 403 };
test("[TC-PDWEB-578] the row of a repository the last run could not read says why and when, until it is another one", async ({ browser }) => {
  const { page, panel } = await open(browser, { connection: "tracker", projects: FOUR }, { errors: [DENIED] });
  const failed = panel.getByTestId("workflow-project-failed");
  await expect(failed).toHaveCount(1);
  await expect(row(panel, "acme/billing").getByTestId("workflow-project-failed")).toHaveText(/20.*30.*The connection may not see this repository\.$/);
  await opener(row(panel, "acme/billing")).click();
  await panel.getByTestId("workflow-project-name-box").fill("acme/bills");
  await expect(failed).toHaveCount(0);
  await expect(page.getByTestId("workflow-save")).toBeEnabled();
});

test("[TC-PDWEB-578] a step with one repository reads no run", async ({ browser }) => {
  const { panel, asked } = await open(browser, { connection: "tracker", project: "acme/app" }, { errors: [DENIED] });
  await expect(panel.getByTestId("workflow-projects")).toBeVisible();
  expect(asked().filter((one) => one.endsWith("/runs/r1"))).toEqual([]);
});

test("[TC-PDWEB-575] the tracker's settings start from the first repository that is on", async ({ browser }) => {
  const { page } = await open(browser, { connection: "tracker", projects: [{ ...FOUR[0], enabled: false }, FOUR[1]] });
  await page.goto("/?part=editor-page&lang=en&tab=settings");
  const region = page.getByTestId("workflow-stages");
  await page.getByRole("button", { name: word("en", "issueEditor/addName") }).click();
  await region.getByRole("button", { name: word("en", "issueEditor/addStage") }).click();
  await expect(page.locator("#tracker-scope")).toHaveValue("acme/site");
});

const SIZES = [[1280, 900], [820, 1180], [390, 844], [320, 568]] as const;
for (const [width, height] of SIZES) {
  for (const dark of [false, true]) {
    const lang: Lang = dark ? "en" : "ko";
    const look = { width, height, dark, lang };
    const name = (what: string): string => `${what}-${width}-${dark ? "dark" : "light"}`;

    const measured = async (page: Page, panel: Locator): Promise<void> => {
      expect(await clipped(page, '[data-testid="workflow-projects"]')).toEqual([]);
      const boxes = await panel.getByTestId("workflow-projects").evaluate((root, touch) => {
        const outer = root.getBoundingClientRect();
        const wrong: string[] = [];
        // What is written under one another does not lie over one another.
        for (const button of root.querySelectorAll('[data-testid="workflow-project-open"] > span')) {
          let bottom = -Infinity;
          for (const line of button.children) {
            const box = line.getBoundingClientRect();
            if (box.top < bottom - 0.5) wrong.push(`over: ${line.textContent}`);
            bottom = box.bottom;
          }
        }
        for (const one of root.querySelectorAll<HTMLElement>("button, input, textarea")) {
          const box = one.getBoundingClientRect();
          if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) wrong.push(`outside: ${one.dataset.testid}`);
          if (!touch) continue;
          // A switch and the circled i keep their drawn size and reach further.
          const reach = getComputedStyle(one, "::after");
          const tall = Math.max(box.height, reach.content !== "none" ? parseFloat(reach.height) || 0 : 0);
          if (tall < 43.5) wrong.push(`${tall}px: ${one.dataset.testid}`);
        }
        return wrong;
      }, width < 900);
      expect(boxes).toEqual([]);
    };
    const show = async (page: Page, target: Locator, what: string): Promise<void> => {
      await target.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await settled(page);
      await shot(page, name(what));
    };

    test(`[TC-PDWEB-579] an empty list, four, an error and a long name fit at ${width}px${dark ? ", dark" : ""}`, async ({ browser }) => {
      const four = await open(browser, { connection: "tracker", projects: [...FOUR, { project: LONG, base: "release/2026-12-with-a-long-name", check: "bun run check && ".repeat(8) }] }, { ...look, errors: [DENIED] });
      const field = four.panel.locator('[data-field="projects"]');
      await expect(four.panel.getByTestId("workflow-project-failed")).toHaveCount(1);
      await measured(four.page, four.panel);
      await show(four.page, field, "four");
      await opener(row(four.panel, "acme/app")).click();
      await measured(four.page, four.panel);
      await show(four.page, field, "four-open");
      await show(four.page, row(four.panel, "acme/app"), "row-open");
      await opener(row(four.panel, LONG)).click();
      await measured(four.page, four.panel);
      await show(four.page, row(four.panel, LONG), "long-name");
      await opener(row(four.panel, "acme/old")).click();
      await measured(four.page, four.panel);
      await show(four.page, row(four.panel, "acme/old"), "no-check");
      await four.panel.getByTestId("workflow-project-add").click();
      await four.page.keyboard.type("acme/app");
      await measured(four.page, four.panel);
      await show(four.page, row(four.panel, "acme/old"), "wrong-row");
      await four.panel.getByTestId("workflow-projects-one").click();
      await measured(four.page, four.panel);
      await show(four.page, field, "back-to-one");
      await four.page.close();

      const empty = await open(browser, { connection: "tracker", projects: [] }, look);
      await expect(empty.panel.locator('[data-field="projects"]').getByTestId("workflow-field-problem")).toBeVisible();
      await measured(empty.page, empty.panel);
      await show(empty.page, empty.panel.locator('[data-field="projects"]'), "empty");
      await empty.page.close();
    });

    test(`[TC-PDWEB-579] fifty rows fit, are narrowed by name and take no more at ${width}px${dark ? ", dark" : ""}`, async ({ browser }) => {
      const { page, panel } = await open(browser, { connection: "tracker", projects: FIFTY }, look);
      await expect(panel.getByTestId("workflow-project-row")).toHaveCount(50);
      const add = panel.getByTestId("workflow-project-add");
      await expect(add).toBeDisabled();
      await expect(add).toHaveAccessibleDescription(w(lang, "full").replace("{max}", "50"));
      await measured(page, panel);
      await show(page, panel.locator('[data-field="projects"]'), "fifty");
      const filter = panel.getByTestId("workflow-projects-filter");
      await filter.fill("SERVICE-5");
      await expect(panel.getByTestId("workflow-project-row")).toHaveCount(2);
      await show(page, panel.locator('[data-field="projects"]'), "fifty-filtered");
      await filter.fill("nowhere");
      await expect(panel.getByTestId("workflow-projects-no-match")).toHaveText(w(lang, "noMatch"));
      await filter.fill("service-50");
      await opener(row(panel, "acme/service-50")).click();
      await panel.getByTestId("workflow-project-remove").click();
      await expect(add).toBeEnabled();
      await add.click();
      // A new row is there to be named, whatever the list was narrowed to.
      await expect(panel.getByTestId("workflow-project-name-box")).toBeFocused();
      await expect(panel.getByTestId("workflow-project-row")).toHaveCount(50);
      await page.close();
    });

    test(`[TC-PDWEB-578] the run says which repository it chose, which it could not read and how many it did not see at ${width}px${dark ? ", dark" : ""}`, async ({ browser }) => {
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 900, isMobile: width < 900, timezoneId: "UTC" });
      const parsed = parseWorkflow(definitionOf({ connection: "tracker", projects: FOUR }));
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
      const output = { found: true, key: "acme/app#42", url: "https://tracker.example.test/acme/app/issues/42", title: "Fix the cart", repository: { project: "acme/app", base: "main", check: "bun run check", land: "base" },
        projectErrors: [DENIED, { project: LONG, code: "ISSUE_NOT_FOUND", status: 404 }], projectsNotLooked: 3, lastProject: "acme/app" };
      const steps = [step("s-start", "start", 0, 1, { nodeType: "trigger.manual", output: null }), step("s-find", "find", 2, 2, { nodeType: "issue.find", hostId: null, output })];
      await openRun(page, `lang=${lang}${dark ? "&dark" : ""}`, { ...succeeded(), steps, definition: parsed.definition }, parsed.definition);
      if (dark) await page.evaluate(() => document.documentElement.classList.add("dark"));
      const entry = page.locator('[data-step-id="s-find"]');
      const result = entry.getByTestId("workflow-projects-result");
      await expect(entry).toBeVisible();
      if (!(await result.count())) await entry.getByTestId("workflow-timeline-entry").click();
      const facts = entry.getByTestId("workflow-step-result");
      await expect(facts.locator('[data-key="repository"] dd')).toHaveText("acme/app");
      await expect(facts.locator('[data-key="land"] dd')).toHaveText(w(lang, "landsBase").replace("{branch}", "main"));
      await expect(result.locator('[data-project="acme/billing"]')).toContainText(w(lang, "unreadable/denied"));
      await expect(result.getByTestId("workflow-projects-not-looked")).toHaveText(w(lang, "notLooked").replace("{count}", "3"));
      expect(await entry.textContent()).not.toMatch(/projectErrors|ISSUE_|lastProject/);
      expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
      await result.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await settled(page);
      await shot(page, name("run"));
      await page.close();
    });
  }
}
