import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { ONE_AI } from "./ais.fixture";
import { clipped, shot } from "./looks";

const CONNECTION = { id: "c1", name: "github", baseUrl: "https://api.github.com", origin: "https://api.github.com", methods: ["GET", "POST"], headerNames: [], internal: false, kind: "github", deployment: null, siteUrl: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z" };
const CREATE = "template-create";

/** Opens the questions, and keeps what Create sends. */
async function open(page: Page, lang: "en" | "ko"): Promise<{ sent: Array<Record<string, unknown>> }> {
  const sent: Array<Record<string, unknown>> = [];
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/ais") return route.fulfill({ json: { ais: ONE_AI } });
    if (pathname === "/api/http-connections") return route.fulfill({ json: { connections: [CONNECTION] } });
    if (pathname === "/api/workflows" && route.request().method() === "POST") {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL_ERROR", message: "kept by the test", statusCode: 500 } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=gallery&lang=${lang}`);
  await page.locator('[data-testid="workflow-template"][data-template="issueDelivery"]').click();
  await expect(page.getByTestId("template-connection")).toBeVisible();
  return { sent };
}
const field = (page: Page, name: string) => page.locator(`[data-template-field="${name}"]`);
const problem = (page: Page, name: string) => page.locator(`[data-testid="template-problem"][data-field="${name}"]`);

for (const [lang, copy] of [["en", en], ["ko", ko]] as const) {
  const words = copy.workflows.gallery;

  test(`[TC-PDAUTO-849] [TC-PDAUTO-871] the form asks for each part and names a missing or wrong answer at its field (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const { sent } = await open(page, lang);
    await shot(page, `delivery-1280-${lang}`);
    // How it runs, the label and the author are other templates' questions.
    for (const other of ["label", "author"]) await expect(field(page, other)).toHaveCount(0);
    await expect(page.getByTestId("template-runs")).toHaveCount(0);
    await page.getByTestId(CREATE).click();
    await expect(field(page, "project")).toBeFocused();
    await expect(problem(page, "folder")).toHaveText(words.problems.folderRequired);
    await expect(problem(page, "tests")).toHaveText(words.problems.testsRequired);
    for (const name of ["working", "finished", "person"]) await expect(problem(page, name)).toHaveText(words.problems.stageRequired);
    await shot(page, `delivery-1280-${lang}-empty`);
    await field(page, "project").fill("acme/app");
    await field(page, "folder").fill("work/app");
    await expect(problem(page, "folder")).toHaveText(words.problems.folder);
    await field(page, "folder").fill("~/work/app");
    await field(page, "tests").fill("npm ci && npm test");
    await field(page, "working").fill("in progress");
    await field(page, "finished").fill("in progress");
    await expect(problem(page, "finished")).toHaveText(words.problems.duplicate);
    await field(page, "finished").fill("in review");
    await field(page, "person").fill("blocked");
    await expect(field(page, "atOnce")).toHaveValue("1");
    await field(page, "atOnce").fill("5");
    await expect(problem(page, "atOnce")).toHaveText(words.problems.atOnce);
    await field(page, "atOnce").fill("2");
    await field(page, "tag").fill("two words");
    await expect(problem(page, "tag")).toHaveText(words.problems.tag);
    await field(page, "tag").fill("build");
    await expect(page.getByTestId("template-problem")).toHaveCount(0);
    expect(sent).toEqual([]);
    await page.getByTestId(CREATE).click();
    await expect.poll(() => sent.length).toBe(1);
    const body = JSON.stringify(sent[0]);
    for (const said of ["acme/app", "~/work/app", "npm ci && npm test", "in review", '"tags":["build"]', '"maxRuns":2', '"connection":"github"']) expect(body).toContain(said);
    expect(body).not.toContain('"id":"merge"');
  });

  test(`[TC-PDAUTO-849] who merges changes the label it asks for and what is made (${lang})`, async ({ page }) => {
    const { sent } = await open(page, lang);
    const finished = page.locator('label[for="template-finished"]');
    await expect(finished).toHaveText(words.delivery.finished.person);
    await page.locator('[data-testid="template-merges-choice"][data-choice="itself"]').click();
    await expect(finished).toHaveText(words.delivery.finished.itself);
    for (const [name, value] of Object.entries({ project: "acme/app", folder: "/srv/app", tests: "make test", working: "a", finished: "b", person: "c" })) await field(page, name).fill(value);
    await page.getByTestId(CREATE).click();
    await expect.poll(() => sent.length).toBe(1);
    expect(JSON.stringify(sent[0])).toContain('"id":"merge"');
  });

  test(`[TC-PDAUTO-850] every field and Create can be reached on a 320px phone (${lang})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await open(page, lang);
    await shot(page, `delivery-320-${lang}-top`);
    await page.getByTestId(CREATE).tap();
    const body = (await page.getByTestId("template-questions-body").boundingBox())!;
    for (const target of [field(page, "connection"), field(page, "project"), field(page, "folder"), field(page, "tests"), field(page, "tag"), field(page, "atOnce"), page.locator('[data-choice="person"]'), page.locator('[data-choice="itself"]'), field(page, "working"), field(page, "finished"), field(page, "person")]) {
      await target.scrollIntoViewIfNeeded();
      const box = (await target.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(43.5);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
      expect(box.y).toBeGreaterThanOrEqual(body.y - 1);
      expect(box.y + box.height).toBeLessThanOrEqual(body.y + body.height + 1);
    }
    const create = (await page.getByTestId(CREATE).boundingBox())!;
    expect(create.y + create.height).toBeLessThanOrEqual(568);
    expect(create.height).toBeGreaterThanOrEqual(43.5);
    expect(await clipped(page, "[data-testid='template-questions-body']")).toEqual([]);
    await field(page, "folder").scrollIntoViewIfNeeded();
    await shot(page, `delivery-320-${lang}-middle`);
    await page.locator('[data-choice="person"]').scrollIntoViewIfNeeded();
    await shot(page, `delivery-320-${lang}-hosts`);
    await field(page, "person").scrollIntoViewIfNeeded();
    await shot(page, `delivery-320-${lang}-end`);
    await context.close();
  });
}
