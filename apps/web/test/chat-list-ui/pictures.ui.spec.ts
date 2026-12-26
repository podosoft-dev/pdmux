/** Pictures of the list for a person to look at; kept only with `SHOTS=<folder>`. */
import { expect, test, type Page } from "@playwright/test";
import { ListServer } from "./fixtures";

const SIZES = [[1440, 820], [1200, 800], [1024, 768], [900, 640], [390, 844], [320, 568]] as const;

test.skip(!process.env.SHOTS, "pictures only");

async function look(page: Page, path: string, server = new ListServer()): Promise<ListServer> {
  await server.serve(page);
  await page.goto(path);
  await expect(page.getByTestId("chat-page")).toBeVisible();
  return server;
}
const shot = async (page: Page, name: string): Promise<void> => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

for (const [width, height] of SIZES) {
  for (const [lang, dark] of [["en", false], ["ko", false], ["ko", true], ["en", true]] as const) {
    test(`list ${width}x${height} ${lang} ${dark ? "dark" : "light"}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 700, baseURL: "http://127.0.0.1:5254" });
      const page = await context.newPage();
      const name = `${width}-${lang}-${dark ? "dark" : "light"}`;
      await look(page, `/terminals/conversations?lang=${lang}${dark ? "&dark" : ""}`);
      await expect(page.getByTestId("chat-row").first()).toBeVisible();
      await shot(page, `list-${name}`);
      await page.getByTestId("chat-row").nth(1).click();
      await expect(page.getByTestId("chat-view")).toBeVisible();
      await shot(page, `chat-${name}`);
      await context.close();
    });
  }
}

for (const [width, height] of [[1440, 820], [320, 568]] as const) {
  test(`states ${width}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 700, baseURL: "http://127.0.0.1:5254" });
    const page = await context.newPage();
    const empty = new ListServer();
    empty.rows = [];
    await look(page, "/terminals/conversations?lang=ko", empty);
    await expect(page.getByTestId("chat-list-none")).toBeVisible();
    await shot(page, `empty-${width}`);
    await page.unrouteAll();
    const server = await look(page, "/terminals/conversations?lang=ko");
    await expect(page.getByTestId("chat-row").first()).toBeVisible();
    if (width < 700) await page.getByTestId("chat-list-search-toggle").click();
    await page.getByTestId("chat-list-search").fill("zzz-nothing");
    await expect(page.getByTestId("chat-list-nothing")).toBeVisible();
    await shot(page, `nothing-${width}`);
    await page.getByTestId("chat-list-search").fill("needle");
    await expect(page.getByTestId("chat-row-hit")).toBeVisible();
    await shot(page, `found-${width}`);
    server.down = true;
    await page.getByTestId("chat-list-search").fill("x");
    await expect(page.getByTestId("chat-list-failed")).toBeVisible();
    await shot(page, `failed-${width}`);
    server.down = false;
    await page.goto("/terminals/conversations?view=history&lang=ko");
    await expect(page.getByTestId("history-search")).toBeVisible();
    await shot(page, `history-${width}`);
    await context.close();
  });
}
