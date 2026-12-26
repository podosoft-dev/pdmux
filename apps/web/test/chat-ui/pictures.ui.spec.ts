import { expect, test, type Page } from "@playwright/test";
import { ENDED_AT, Server } from "./fixtures";

/** Pictures to look at: `SHOTS=<folder>`. Without it nothing runs. */
const folder = process.env.SHOTS;

const STATES: Record<string, { query: string; prepare?: (server: Server) => void; after?: (page: Page, server: Server) => Promise<void> }> = {
  usual: { query: "" },
  working: { query: "activity=busy" },
  ended: { query: "ended=1", prepare: (server) => void (server.endedAt = ENDED_AT) },
  empty: { query: "", prepare: (server) => void ((server.notes = []), (server.chats = [])) },
  missing: { query: "", prepare: (server) => void server.down.add("ai") },
  failed: { query: "", prepare: (server) => void server.down.add("ai").add("notes") },
  away: {
    query: "",
    after: async (page, server) => {
      server.down.add("ai").add("notes");
      await page.evaluate(() => (window as never as { chat: { stale(now: boolean): void } }).chat.stale(true));
      await expect(page.getByTestId("chat-away")).toBeVisible({ timeout: 10_000 });
    },
  },
  nohead: { query: "head=0" },
};

for (const [width, height] of [[420, 820], [390, 560], [320, 400]] as const) {
  for (const [name, state] of Object.entries(STATES)) {
    test(`pictures ${name} ${width}x${height}`, async ({ page }) => {
      test.skip(!folder, "only with SHOTS");
      await page.setViewportSize({ width, height });
      for (const [theme, lang] of [["", "ko"], ["&dark=1", "ko"], ["", "en"]] as const) {
        const server = new Server();
        server.unseen = { notes: 1, answers: 1 };
        state.prepare?.(server);
        await server.serve(page);
        await page.goto(`/?lang=${lang}&${state.query}${theme}`);
        await expect(page.getByTestId("chat-thread")).not.toHaveAttribute("data-chat-state", "reading");
        await state.after?.(page, server);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${folder}/${name}-${width}-${lang}${theme ? "-dark" : ""}.png` });
        await page.unrouteAll();
      }
    });
  }
}

test("pictures of the menu, the long answer and the filters", async ({ page }) => {
  test.skip(!folder, "only with SHOTS");
  await page.setViewportSize({ width: 420, height: 820 });
  const server = new Server();
  await server.serve(page);
  await page.goto("/?lang=ko&terminal=1");
  await expect(page.getByTestId("chat-thread")).toHaveAttribute("data-chat-state", "shown");
  await page.getByTestId("chat-menu").click();
  await page.screenshot({ path: `${folder}/menu.png` });
  await page.keyboard.press("Escape");
  await page.locator('[data-testid="chat-message"]').filter({ hasText: "Both places change" }).evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${folder}/long-answer.png` });
  await page.getByTestId("chat-note").filter({ hasText: "stars" }).evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${folder}/notes.png` });
  await page.getByTestId("chat-filter-sender").click();
  await page.screenshot({ path: `${folder}/senders.png` });
});
