import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { ONE_AI } from "./ais.fixture";
import { clipped, shot } from "./looks";

const CONNECTION = { id: "c1", name: "github-of-the-customer-portal", baseUrl: "https://api.github.com", origin: "https://api.github.com", methods: ["GET", "POST"], headerNames: [], internal: false, kind: "github", deployment: null, siteUrl: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z" };

/** Opens the questions of the GitHub template; the list of connections is answered when the test says so. */
async function ask(page: Page, query: string): Promise<{ answer: () => void }> {
  let answer = (): void => undefined;
  const held = new Promise<void>((done) => (answer = done));
  await page.route("**/api/**", async (route) => {
    if (new URL(route.request().url()).pathname === "/api/ais") return route.fulfill({ json: { ais: ONE_AI } });
    if (new URL(route.request().url()).pathname !== "/api/http-connections") return route.fulfill({ json: {} });
    await held;
    return route.fulfill({ json: { connections: [CONNECTION, { ...CONNECTION, id: "c2", name: "github-enterprise" }] } });
  });
  await page.goto(`/?part=gallery&${query}`);
  await page.locator('[data-testid="workflow-template"][data-template="githubIssues"]').click();
  await expect(page.getByTestId("template-connection-loading")).toBeVisible();
  return { answer };
}

test("[TC-PDWEB-499] a list of connections that comes late leaves the focus in the field the person types in", async ({ page }) => {
  const { answer } = await ask(page, "lang=en");
  const repository = page.locator('[data-template-field="project"]');
  await repository.click();
  await page.keyboard.type("acme/");
  answer();
  await expect(page.getByTestId("template-connection")).toBeVisible();
  // Past the moment the window would take the focus: the rest of the typing still lands in the field.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.type("shop");
  await expect(repository).toBeFocused();
  await expect(repository).toHaveValue("acme/shop");
});

test("[TC-PDWEB-499] typing where the window itself put the focus keeps it too, with no press first", async ({ page }) => {
  const { answer } = await ask(page, "lang=en");
  // The questions replace the pressed card, and the window moves the focus to the first field there is.
  const repository = page.locator('[data-template-field="project"]');
  await expect(repository).toBeFocused();
  await page.keyboard.type("acme/");
  answer();
  await expect(page.getByTestId("template-connection")).toBeVisible();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.type("shop");
  await expect(repository).toHaveValue("acme/shop");
  await shot(page, "connections-came-late");
});

test("[TC-PDWEB-499] on a touch screen no field that is typed into takes the focus, which would open the keyboard over the questions", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const { answer } = await ask(page, "lang=en");
  const focus = () => page.evaluate(() => ({ tag: document.activeElement?.tagName, dialog: document.activeElement?.closest("[role='dialog']") !== null }));
  await expect.poll(focus).toEqual({ tag: "DIV", dialog: true });
  answer();
  await expect(page.getByTestId("template-connection")).toBeVisible();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const { tag, dialog } = await focus();
  expect([tag !== "INPUT" && tag !== "TEXTAREA", dialog]).toEqual([true, true]);
  // The explanation beside the title did not open by itself either.
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
  await shot(page, "template-questions-390-en-touch");
  await context.close();
});

test("[TC-PDWEB-499] with nobody in a field yet, the first field still takes the focus when the list comes", async ({ page }) => {
  const { answer } = await ask(page, "lang=en");
  answer();
  await expect(page.getByTestId("template-connection")).toBeFocused();
});

for (const [width, height, query] of [[1440, 900, "lang=en"], [1440, 900, "lang=ko"], [390, 844, "lang=en"], [390, 844, "lang=ko"], [1440, 900, "lang=ko&dark"]] as const) {
  test(`[TC-PDAUTO-452] the card of the alert template says it waits for a start approval, whole on screen (${width} ${query})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
    await page.goto(`/?part=gallery&${query}`);
    const card = page.locator('[data-testid="workflow-template"][data-template="alertInvestigation"]');
    await card.scrollIntoViewIfNeeded();
    await expect(card).toContainText((query.startsWith("lang=ko") ? ko : en).workflows.templates.alertInvestigation.description);
    expect(await clipped(page, "[data-testid=workflow-gallery]")).toEqual([]);
    // The text stays inside its own card, whatever its length.
    const over = await page.getByTestId("workflow-template").evaluateAll((cards) => cards.filter((one) => one.scrollHeight > one.clientHeight + 1 || one.scrollWidth > one.clientWidth + 1).map((one) => one.getAttribute("data-template")));
    expect(over).toEqual([]);
    await shot(page, `templates-${width}-${query.replace(/[^a-z]/g, "-")}`);
  });
}
