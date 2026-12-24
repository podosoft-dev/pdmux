import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

const HOSTS = [
  { id: "3f0c7c1e-8d9b-4b5e-9c55-2f6a1d0b7a42", label: "release-host-with-a-rather-long-name-in-the-second-data-centre", tags: [], os: "linux" },
  { id: "4f0c7c1e-8d9b-4b5e-9c55-2f6a1d0b7a42", label: "mac-mini", tags: [], os: "darwin" },
  { id: "5f0c7c1e-8d9b-4b5e-9c55-2f6a1d0b7a42", label: "desk", tags: [], os: "windows" },
];
const COMMANDS = { deployTest: "./deploy.sh test", checkTest: "curl -fsS https://test.example.com/health", deployProduction: "./deploy.sh production", checkProduction: "curl -fsS https://example.com/health" };
const CREATE = "template-create";

/** Opens the questions with no AI and no connection there: a release needs neither. Keeps what Create sends. */
async function open(page: Page, lang: "en" | "ko", hosts = HOSTS): Promise<{ sent: Array<Record<string, unknown>>; asked: string[] }> {
  const sent: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    asked.push(pathname);
    if (pathname === "/api/ais") return route.fulfill({ json: { ais: [] } });
    if (pathname === "/api/workflows" && route.request().method() === "POST") {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL_ERROR", message: "kept by the test", statusCode: 500 } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=gallery&lang=${lang}&hosts=${encodeURIComponent(JSON.stringify(hosts))}`);
  await page.locator('[data-testid="workflow-template"][data-template="release"]').click();
  await expect(page.getByTestId("template-host")).toBeVisible();
  return { sent, asked };
}
const field = (page: Page, name: string) => page.locator(`[data-template-field="${name}"]`);
const problem = (page: Page, name: string) => page.locator(`[data-testid="template-problem"][data-field="${name}"]`);

for (const [lang, copy] of [["en", en], ["ko", ko]] as const) {
  const words = copy.workflows.gallery;

  test(`[TC-PDAUTO-862] the form asks for each part and names a missing or wrong answer at its field (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const { sent, asked } = await open(page, lang);
    await expect(page.getByTestId("template-host")).toBeFocused();
    await shot(page, `release-1280-${lang}`);
    // The tracker, the repository's name and the coding CLI are other templates' questions.
    for (const other of ["connection", "project", "label"]) await expect(field(page, other)).toHaveCount(0);
    await expect(page.locator("#template-coder")).toHaveCount(0);
    expect(asked).not.toContain("/api/http-connections");
    await page.getByTestId(CREATE).click();
    await expect(page.getByTestId("template-host")).toBeFocused();
    await expect(problem(page, "host")).toHaveText(words.problems.hostRequired);
    await expect(problem(page, "folder")).toHaveText(words.problems.folderRequired);
    for (const name of Object.keys(COMMANDS)) await expect(problem(page, name)).toHaveText(words.problems.commandRequired);
    await shot(page, `release-1280-${lang}-empty`);
    await page.getByTestId("template-host").click();
    await expect(page.getByRole("option", { name: /desk/ })).toBeDisabled();
    await page.getByRole("option", { name: "mac-mini" }).click();
    await field(page, "folder").fill("work/app");
    await expect(problem(page, "folder")).toHaveText(words.problems.folder);
    await field(page, "folder").fill("~/work/app");
    for (const [name, value] of Object.entries(COMMANDS)) await field(page, name).fill(value);
    await expect(page.getByTestId("template-problem")).toHaveCount(0);
    expect(sent).toEqual([]);
    await page.getByTestId(CREATE).click();
    await expect.poll(() => sent.length).toBe(1);
    const body = JSON.stringify(sent[0]);
    for (const said of [HOSTS[1]!.id, "~/work/app", ...Object.values(COMMANDS), '"type":"approval"']) expect(body).toContain(said);
  });

  test(`[TC-PDAUTO-857] [TC-PDAUTO-862] a person is asked unless the author says not to (${lang})`, async ({ page }) => {
    // With one host there is nothing to choose.
    const { sent } = await open(page, lang, [HOSTS[0]!, HOSTS[2]!]);
    await expect(page.locator('[data-testid="template-approval-choice"][data-choice="person"]')).toHaveAttribute("aria-checked", "true");
    await page.locator('[data-testid="template-approval-choice"][data-choice="none"]').click();
    for (const [name, value] of Object.entries({ folder: "/srv/app", ...COMMANDS })) await field(page, name).fill(value);
    await page.getByTestId(CREATE).click();
    await expect.poll(() => sent.length).toBe(1);
    expect(JSON.stringify(sent[0])).toContain(HOSTS[0]!.id);
    expect(JSON.stringify(sent[0])).not.toContain('"type":"approval"');
  });

  test(`[TC-PDAUTO-862] every field and Create can be reached on a 320px phone (${lang})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await open(page, lang);
    await shot(page, `release-320-${lang}-top`);
    await page.getByTestId(CREATE).tap();
    const body = (await page.getByTestId("template-questions-body").boundingBox())!;
    const targets = [page.getByTestId("template-host"), field(page, "folder"), ...Object.keys(COMMANDS).map((name) => field(page, name)), page.locator('[data-choice="person"]'), page.locator('[data-choice="none"]')];
    for (const target of targets) {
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
    await field(page, "checkTest").scrollIntoViewIfNeeded();
    await shot(page, `release-320-${lang}-middle`);
    await page.locator('[data-choice="none"]').scrollIntoViewIfNeeded();
    await shot(page, `release-320-${lang}-end`);
    await context.close();
  });
}
