import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

async function open(page: Page, lang = "en", newer = false): Promise<{ version: number; user: string }> {
  const server = { version: 1, user: "owner" };
  await page.route("**/api/test/editor-page", (route) => route.fulfill({ json: {
    user: { id: server.user }, hosts: [], canManage: false, connections: [], programs: null,
    workflow: {
      id: "pick", ownerId: server.user, currentVersion: server.version, name: "Pick", enabled: false,
      definition: {
        schema: "pdmux.workflow/v1", name: "Pick", inputs: [],
        nodes: [
          { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
          { id: "pick", type: "session.pick", config: { want: "shell", ...(newer ? { futureSetting: true } : {}) }, position: { x: 320, y: 0 } },
        ],
        edges: [{ id: "e", from: "start", to: "pick", when: "success" }],
      },
    },
  } }));
  await page.goto(`/?part=editor-page&tab=settings&lang=${lang}`);
  await expect(page.getByTestId("workflow-settings-name")).toHaveValue("Pick");
  return server;
}

async function upgrade(page: Page): Promise<void> {
  await page.evaluate(() => dispatchEvent(new Event("disconnected")));
  await page.evaluate(() => {
    document.documentElement.dataset.upgraded = "yes";
    dispatchEvent(new Event("reconnected"));
  });
  await expect(page.getByTestId("workflow-upgrade")).toBeVisible();
}

for (const [lang, width] of [["en", 1280], ["ko", 320]] as const) {
  test(`[TC-PDWEB-571] ${lang} stop blaming the draft on reconnect`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await open(page, lang);
    const name = page.getByTestId("workflow-settings-name");
    await name.fill("");
    const problems = page.getByTestId("workflow-problems");
    if (width > 900) await expect(problems).toBeVisible();
    const header = page.getByTestId("workflow-editor-header");
    const before = await header.boundingBox();
    expect(before?.height).toBeGreaterThan(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/upgrade-before-${lang}.png` });
    await upgrade(page);
    await expect(problems).toHaveCount(0);
    await name.fill("My draft");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();
    const banner = page.getByTestId("workflow-upgrade");
    expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
    expect((await banner.boundingBox())!.y).toBeGreaterThanOrEqual(before!.y + before!.height);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/upgrade-after-${lang}.png` });
  });
}

test("[TC-PDWEB-572] restore an unsaved edit once on explicit reload", async ({ page }) => {
  await open(page);
  const name = page.getByTestId("workflow-settings-name");
  await name.fill("My draft");
  await upgrade(page);
  await page.getByTestId("workflow-reload").click();
  await expect(page.getByTestId("workflow-upgrade")).toHaveCount(0);
  await expect(name).toHaveValue("My draft");
  await expect(page.getByTestId("workflow-save")).toBeEnabled();
  await page.reload();
  await expect(name).toHaveValue("Pick");
});

test("[TC-PDWEB-572] a new account never sees the old draft", async ({ page }) => {
  const server = await open(page);
  await page.getByTestId("workflow-settings-name").fill("Private draft");
  await upgrade(page);
  server.user = "someone-else";
  await page.getByTestId("workflow-reload").click();
  await expect(page.getByTestId("workflow-settings-name")).toHaveValue("Pick");
  await expect(page.getByTestId("workflow-download-draft")).toHaveCount(0);
});

test("[TC-PDWEB-572] keep the page if the browser cannot store the draft", async ({ page }) => {
  await open(page);
  await page.getByTestId("workflow-settings-name").fill("Keep this");
  await upgrade(page);
  await page.evaluate(() => Object.defineProperty(window, "sessionStorage", { get() { throw new Error("blocked"); } }));
  await page.getByTestId("workflow-reload").click();
  await expect(page.getByTestId("workflow-upgrade")).toContainText("Could not keep");
  await expect(page.getByTestId("workflow-settings-name")).toHaveValue("Keep this");
});

test("[TC-PDWEB-573] keep the newer server version and offer the older draft separately", async ({ page }) => {
  const server = await open(page);
  await page.getByTestId("workflow-settings-name").fill("Local changes");
  await upgrade(page);
  server.version++;
  await page.getByTestId("workflow-reload").click();
  await expect(page.getByTestId("workflow-settings-name")).toHaveValue("Pick");
  await expect(page.getByTestId("workflow-save")).toBeDisabled();
  const download = page.waitForEvent("download");
  await page.getByTestId("workflow-download-draft").click();
  const file = await (await download).path();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ name: "Local changes" });
});

test("[TC-PDWEB-574] check again just before writing even without a reconnect", async ({ page }) => {
  await open(page);
  const writes: string[] = [];
  await page.route("**/api/workflows/pick", (route) => {
    writes.push(route.request().method());
    return route.abort();
  });
  await page.getByTestId("workflow-settings-name").fill("Save this");
  await expect(page.getByTestId("workflow-save")).toBeEnabled();
  await page.evaluate(() => (document.documentElement.dataset.upgraded = "yes"));
  await page.keyboard.press("Control+s");
  await expect(page.getByTestId("workflow-upgrade")).toBeVisible();
  expect(writes).toEqual([]);
});

test("[TC-PDWEB-571] a newer setting stops appearing as a fault in the saved workflow", async ({ page }) => {
  await open(page, "en", true);
  await expect(page.getByTestId("workflow-problems")).toBeVisible();
  await upgrade(page);
  await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
  await page.getByTestId("workflow-settings-name").fill("Edited");
  await expect(page.getByTestId("workflow-save")).toBeDisabled();
});

test("[TC-PDWEB-574] a current tab can still save", async ({ page }) => {
  await open(page);
  await page.route("**/api/workflows/pick", (route) => route.abort());
  await page.getByTestId("workflow-settings-name").fill("Edited");
  const sent = page.waitForRequest((request) => request.method() === "PUT" && request.url().endsWith("/workflows/pick"), { timeout: 5000 });
  await page.getByTestId("workflow-save").click();
  expect((await sent).postDataJSON()).toMatchObject({ definition: { name: "Edited" } });
});
