import { expect, test, type Page } from "@playwright/test";
import { shot } from "./looks";

const CONNECTION = { id: "c1", name: "github-of-the-customer-portal", baseUrl: "https://api.github.com", origin: "https://api.github.com", methods: ["GET", "POST"], headerNames: [], internal: false, kind: "github", deployment: null, siteUrl: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z" };

/** Opens the questions of the GitHub template; the list of connections is answered when the test says so. */
async function ask(page: Page, query: string): Promise<{ answer: () => void }> {
  let answer = (): void => undefined;
  const held = new Promise<void>((done) => (answer = done));
  await page.route("**/api/**", async (route) => {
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

test("[TC-PDWEB-499] with nobody in a field yet, the first field still takes the focus when the list comes", async ({ page }) => {
  const { answer } = await ask(page, "lang=en");
  answer();
  await expect(page.getByTestId("template-connection")).toBeFocused();
});
