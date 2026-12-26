import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import { AS_OF, HOST, ListServer, LONG_NAME } from "./fixtures";

const copy = en.chatList;
const CHATS = "/terminals/conversations";

async function open(page: Page, path = CHATS, server = new ListServer()): Promise<ListServer> {
  await server.serve(page);
  await page.goto(path);
  return server;
}
const list = (page: Page) => page.getByTestId("chat-list-column").getByTestId("chat-list");
const items = (page: Page) => page.getByTestId("chat-row");
const named = (page: Page, name: string) => items(page).filter({ has: page.getByTestId("chat-row-name").getByText(name, { exact: true }) });
const ready = (page: Page) => expect(list(page)).toHaveAttribute("data-status", "ready");
const fire = (page: Page, kind: "notes" | "conversations" | "seen") => page.evaluate((k) => (window as unknown as { chat: { fire: (kind: string) => void } }).chat.fire(k), kind);
const sessionAsked = (server: ListServer) => server.asked.filter((one) => one.path.startsWith("/chat/sessions"));

test("[TC-PDCOORD-293] [TC-PDCOORD-318] the waiting session is first, then the newest, each row saying what is new", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await open(page);
  await ready(page);
  await expect(page.getByTestId("chat-list-waiting")).toContainText(copy.needsYou);
  await expect(page.getByTestId("chat-list-waiting").locator("[data-attention-count]")).toHaveText("1");
  await expect(items(page).nth(0).getByTestId("chat-row-name")).toHaveText("review");
  await expect(items(page).nth(1).getByTestId("chat-row-name")).toHaveText("issues");
  await expect(items(page).nth(2).getByTestId("chat-row-name")).toHaveText("deploy");
  await expect(items(page).nth(0).getByTestId("chat-row-preview")).toHaveText("Waits for approval: Bash: git push origin fix/42");
  await expect(items(page).nth(0).getByTestId("chat-row-preview")).toHaveClass(/text-status-warning/);
  const deploy = named(page, "deploy");
  await expect(deploy.getByTestId("chat-row-host")).toHaveText("build-01");
  await expect(deploy.getByTestId("chat-row-preview")).toHaveText("issues: I only change the add branch at line 13. I will not touch anything above it.");
  await expect(deploy.getByTestId("chat-row-time")).toHaveText("05:06");
  await expect(deploy.getByTestId("chat-row-count")).toContainText("1");
  await expect(deploy.getByTestId("chat-row-name")).toHaveCSS("font-weight", "500");
  await expect(named(page, "issues").getByTestId("chat-row-name")).toHaveCSS("font-weight", "400");
  await expect(named(page, "issues").getByTestId("chat-row-count")).toHaveCount(0);
  await expect(named(page, "docs").getByTestId("chat-row-preview")).toHaveText("me: Please write the new command in the README.");
  await expect(named(page, "nightly").getByTestId("chat-row-time")).toHaveText(copy.yesterday);
  await expect(named(page, "migrate").getByTestId("chat-row-time")).toHaveText("December 23");
  await expect(named(page, "migrate").getByTestId("chat-row-ended")).toHaveText(copy.ended);
  // pdmux's own sentence is not shown as somebody's words.
  await expect(named(page, "wake").getByTestId("chat-row-preview")).toHaveText(en.chat.wake);
});

test("[TC-PDCOORD-294] search reads after a pause, marks what it found, and a late older answer loses", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = new ListServer();
  server.delay.add("need");
  await open(page, CHATS, server);
  await ready(page);
  const search = page.getByTestId("chat-list-search");
  await search.fill("need");
  await expect.poll(() => server.held.has("need")).toBe(true);
  await search.fill("needle-old");
  await expect(items(page)).toHaveCount(1);
  await expect(named(page, "issues").getByTestId("chat-row-hit")).toHaveText("needle-old");
  // The match stands on the line, not behind where it is cut.
  const hit = (await named(page, "issues").getByTestId("chat-row-hit").boundingBox())!;
  const line = (await named(page, "issues").getByTestId("chat-row-preview").boundingBox())!;
  expect(hit.x + hit.width).toBeLessThanOrEqual(line.x + line.width);
  server.held.get("need")!();
  await page.waitForTimeout(300);
  await expect(items(page)).toHaveCount(1);
  await expect(named(page, "issues").getByTestId("chat-row-preview")).toContainText("title needle-old");
  await search.fill("WEB-02");
  await expect(items(page)).toHaveCount(2);
  await expect(named(page, "docs").getByTestId("chat-row-hit")).toHaveText("web-02");
});

test("[TC-PDCOORD-295] all, new, AI and notes filter on the server", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await page.getByTestId("chat-show-new").click();
  await expect(items(page)).toHaveCount(4);
  await expect(page.getByTestId("chat-show-new")).toHaveAttribute("aria-pressed", "true");
  // By what a session has, whatever its newest message is: `issues` has both.
  await page.getByTestId("chat-show-notes").click();
  await expect(named(page, "deploy")).toHaveCount(1);
  await expect(named(page, "issues")).toHaveCount(1);
  await expect(named(page, "tasklist")).toHaveCount(0);
  await page.getByTestId("chat-show-ai").click();
  await expect(named(page, "issues")).toHaveCount(1);
  await expect(named(page, "tasklist")).toHaveCount(1);
  await expect(named(page, "deploy")).toHaveCount(0);
  await page.getByTestId("chat-show-all").click();
  await expect(named(page, "deploy")).toHaveCount(1);
  // Reading again on a change asks for the same filter, so a repeat says nothing.
  const asked = sessionAsked(server).map((one) => one.path.match(/show=(\w+)/)![1]);
  expect(asked.filter((show, index) => show !== asked[index - 1])).toEqual(["all", "new", "notes", "ai", "all"]);
});

test("[TC-PDCOORD-296] choosing names the session in the address without a history step, and ids of older links open it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = new ListServer();
  const chat = server.rows.find((one) => one.name === "tasklist")!.conversations[0]!.id;
  await open(page, CHATS, server);
  await ready(page);
  await expect(page.getByTestId("chat-choose")).toHaveText(copy.choose);
  const length = await page.evaluate(() => history.length);
  await named(page, "issues").click();
  await expect(page).toHaveURL(/conversations\?session=11111111-1111-4111-8111-111111111111%2Ftmux%2F%241$/);
  await expect(page.getByTestId("chat-view")).toHaveAttribute("data-session", "$1");
  await expect(named(page, "issues")).toHaveAttribute("aria-current", "true");
  await named(page, "deploy").click();
  await expect(page.getByTestId("chat-view")).toHaveAttribute("data-session", "$2");
  expect(await page.evaluate(() => history.length)).toBe(length);

  await page.goto(`${CHATS}?id=${chat}`);
  await expect(page.getByTestId("chat-view")).toHaveAttribute("data-session", "$3");
  await expect(page).toHaveURL(/session=.*%243$/);

  await page.goto(`${CHATS}?id=c0000000-0000-4000-8000-999999999999`);
  await expect(page.getByTestId("chat-list-notice")).toHaveText(en.conversationNav.gone);
  await expect(page).toHaveURL(/conversations$/);
  await expect(items(page).first()).toBeVisible();

  await page.goto(`${CHATS}?session=22222222-2222-4222-8222-222222222222%2Ftmux%2F%241`);
  await expect(page.getByTestId("chat-list-notice")).toHaveText(en.conversationNav.gone);
});

// The row under the terminals' list, the page's heading and its title are one place with one name.
for (const width of [1440, 390]) {
  test(`[TC-PDCOORD-233] the page is headed and titled as chat at ${width}px, also on the search of every note`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    await ready(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.conversationNav.title, { useInnerText: true });
    await expect(page).toHaveTitle(`${en.conversationNav.title} · PDMux`);
    await page.goto(`${CHATS}?view=history`);
    await expect(page.getByRole("heading", { name: copy.searchNotes })).toBeVisible();
    await expect(page).toHaveTitle(`${en.conversationNav.title} · PDMux`);
  });
}

test("[TC-PDCOORD-228] both a running and a new session need consent, and only the chosen one is connected", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  const connect = page.getByTestId("conversation-connect");
  const posts = () => server.asked.filter((one) => one.method === "POST" && one.path.startsWith("/conversations")).map((one) => one.body);
  await page.getByTestId("chat-list-new").click();
  await expect(connect).toBeDisabled();
  await page.getByRole("checkbox").click();
  await connect.click();
  await expect.poll(() => posts().length).toBe(1);
  expect(posts()[0]).toEqual({ hostId: expect.any(String), backend: "tmux", sessionKey: "$1", provider: "claude" });

  await page.getByTestId("chat-list-new").click();
  await page.getByRole("button", { name: en.conversations.create }).click();
  await page.getByLabel(en.conversations.cwd).fill("/srv/app");
  await page.getByLabel(en.conversations.model).fill("sonnet");
  const name = page.getByLabel(en.conversations.name);
  await name.fill("bad name");
  await page.getByRole("checkbox").click();
  await expect(connect).toBeDisabled();
  await name.fill("release");
  await connect.click();
  await expect.poll(() => posts().length).toBe(3);
  expect(posts()[1]).toMatchObject({ name: "release", cwd: "/srv/app", model: "sonnet", provider: "claude", requestId: expect.any(String) });
  expect(posts()[2]).toMatchObject({ sessionKey: "$7" });
});

test("[TC-PDCOORD-297] searching every note is in the list's menu, with its filters, and leads back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await page.getByTestId("chat-list-menu").click();
  await page.getByTestId("chat-list-search-notes").click();
  await expect(page).toHaveURL(/view=history$/);
  await expect(page.getByRole("heading", { name: copy.searchNotes })).toBeVisible();
  await page.getByTestId("history-filters").click();
  await expect(page.getByTestId("history-search")).toBeVisible();
  await expect.poll(() => server.asked.some((one) => one.path.startsWith("/notes/history"))).toBe(true);
  await expect(items(page).first()).toBeVisible();
  await page.getByTestId("chat-page-close").click();
  await expect(page.getByTestId("chat-choose")).toBeVisible();
});

test("[TC-PDCOORD-298] the next page joins as the end comes near, and a message arriving loses and repeats no row", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await expect(items(page)).toHaveCount(40);
  await list(page).evaluate((box) => (box.scrollTop = box.scrollHeight));
  await expect(items(page)).toHaveCount(62);
  const keys = () => items(page).evaluateAll((all) => all.map((one) => (one as HTMLElement).dataset.chatKey));
  expect(new Set(await keys()).size).toBe(62);

  // A row far down is read, and then gets a message: it moves to the top, the others stay.
  await list(page).evaluate((box) => (box.scrollTop = 900));
  const first = () => list(page).evaluate((box) => {
    const top = box.getBoundingClientRect().top;
    const row = [...box.querySelectorAll<HTMLElement>("[data-chat-key]")].find((one) => one.getBoundingClientRect().bottom > top)!;
    return { key: row.dataset.chatKey, offset: Math.round(row.getBoundingClientRect().top - top) };
  });
  const before = await first();
  const moved = server.rows.find((one) => one.name === "batch-52")!;
  moved.last = { ...moved.last!, at: "2026-12-25T05:59:00.000Z", text: "late news" };
  moved.answers = 1;
  await fire(page, "conversations");
  await expect(items(page).nth(1)).toContainText("late news");
  expect(await first()).toEqual(before);
  expect(new Set(await keys()).size).toBe(62);
  await expect(items(page)).toHaveCount(62);
});

test("[TC-PDCOORD-299] mark all as seen clears the counts it had, and what comes later counts again", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await expect(named(page, "nightly").getByTestId("chat-row-count")).toContainText("3");
  await page.getByTestId("chat-list-menu").click();
  await page.getByTestId("chat-list-see-all").click();
  await expect(page.getByTestId("chat-row-count")).toHaveCount(0);
  const marked = server.asked.find((one) => one.path === "/chat/seen-all")?.body as { at: string };
  expect(marked.at.slice(0, 19)).toBe(AS_OF.slice(0, 19));
  server.arrive("$4", "The command is in the README.");
  server.arrive("$4", "And in the help.");
  await fire(page, "conversations");
  await expect(named(page, "docs").getByTestId("chat-row-count")).toContainText("2");
});

test("[TC-PDCOORD-230] [TC-PDCOORD-300] a new conversation starts from the list's head, and the retention setting is in its menu", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await page.getByTestId("chat-list-new").click();
  await expect(page.getByRole("heading", { name: copy.newChat }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: en.conversations?.existing ?? "Running session" })).toBeVisible();
  await page.getByTestId("chat-page-close").click();
  await page.getByTestId("chat-list-menu").click();
  await page.getByTestId("chat-list-retention").click();
  await page.getByTestId("chat-retention-days").fill("366");
  await expect(page.getByTestId("chat-retention-save")).toBeDisabled();
  await page.getByTestId("chat-retention-days").fill("14");
  await page.getByTestId("chat-retention-save").click();
  await expect(page.getByTestId("chat-retention")).toHaveCount(0);
  expect(server.asked.find((one) => one.path === "/conversations/retention")?.body).toEqual({ days: 14 });
});

test("[TC-PDCOORD-300] who cannot manage has no retention item", async ({ page }) => {
  const server = new ListServer();
  server.canManage = false;
  await open(page, CHATS, server);
  await ready(page);
  await page.getByTestId("chat-list-menu").click();
  await expect(page.getByTestId("chat-list-see-all")).toBeVisible();
  await expect(page.getByTestId("chat-list-retention")).toHaveCount(0);
});

const report = (page: Page, tmuxId: string | null, name = "", createdAt = 0) =>
  page.evaluate(([id, called, born]) => (window as unknown as { chat: { report: (...said: unknown[]) => void } }).chat.report(id, called, born), [tmuxId, name, createdAt] as const);
/** Something changed, and the longest wait of the list is over. */
async function settled(page: Page): Promise<void> {
  await fire(page, "conversations");
  await page.clock.fastForward(11_000);
}
/** A message after a quiet time: it is read at once, and what tells it has its whole time on screen. */
async function arrive(page: Page, server: ListServer, sessionKey: string, text: string): Promise<void> {
  await page.clock.fastForward(11_000);
  server.arrive(sessionKey, text);
  await fire(page, "conversations");
}
const ISSUES = `${CHATS}?session=${HOST}/tmux/$1`;
const chosen = (page: Page) => page.locator("[data-testid='chat-row'][aria-current]");
const notice = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });
const heading = (page: Page) => page.getByTestId("chat-main").locator("header").getByRole("heading", { name: copy.newChat });
const ended = (page: Page): string | null => new URL(page.url()).searchParams.get("ended");

test("[TC-PDCOORD-315] a press on the row of the next session with the same id opens it, and it stays open", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, ISSUES);
  await ready(page);
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("issues");
  server.end("$1");
  await report(page, null);
  await settled(page);
  await expect(chosen(page).getByTestId("chat-row-ended")).toBeVisible();
  server.start("$1", "payroll");
  await report(page, "$1", "payroll", 2);
  await settled(page);
  // Who reads the end of the session before stays with it.
  await expect(named(page, "payroll")).toBeVisible();
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("issues");
  // The row says all the page needs to open it: nothing has to be read for that.
  server.sessionDown = server.down = true;
  await named(page, "payroll").click();
  await settled(page);
  await page.waitForTimeout(300);
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("payroll");
  await expect(page.getByTestId("chat-main")).toContainText("payroll");
  expect(ended(page)).toBeNull();
});

test("[TC-PDCOORD-315] the address names the end of the session as soon as it ended, under a new conversation too", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, ISSUES);
  await ready(page);
  await page.getByTestId("chat-list-new").click();
  await expect(heading(page)).toBeVisible();
  // The end, and another session with its id, between two reads of the list: the host says it first.
  server.end("$1");
  server.start("$1", "payroll");
  await report(page, "$1", "payroll", 2);
  await expect.poll(() => ended(page)).toMatch(/^2026-12-25T06:00:01/);
  await expect(heading(page)).toBeVisible();
  await page.getByRole("button", { name: en.conversations.cancel, exact: true }).click();
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("issues");
  await expect(page.getByTestId("chat-main")).toContainText("issues");
});

test("[TC-PDCOORD-321] what was being written as the session ended is still there under its ended address", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, ISSUES);
  await ready(page);
  await page.getByTestId("chat-composer").getByRole("textbox").fill("for the one that ran");
  server.end("$1");
  await report(page, null);
  await settled(page);
  await expect.poll(() => ended(page)).not.toBeNull();
  await expect(page.getByTestId("chat-composer-left").getByRole("textbox")).toHaveValue("for the one that ran");
  server.start("$1", "payroll");
  await report(page, "$1", "payroll", 2);
  await settled(page);
  await named(page, "payroll").click();
  await settled(page);
  await expect(page.getByTestId("chat-main")).toContainText("payroll");
  await expect(page.getByTestId("chat-composer").getByRole("textbox")).toHaveValue("");
  await expect(page.getByTestId("chat-composer-left")).toHaveCount(0);
});

test("[TC-PDCOORD-323] what was being written goes along to the ended address when the host names the next session first", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, ISSUES);
  await ready(page);
  await page.getByTestId("chat-composer").getByRole("textbox").fill("for the one that ran");
  // The end, and another session with its id, before the list is read again.
  server.end("$1");
  server.start("$1", "payroll");
  await report(page, "$1", "payroll", 2);
  await expect.poll(() => ended(page)).not.toBeNull();
  await expect(page.getByTestId("chat-composer-left").getByRole("textbox")).toHaveValue("for the one that ran");
  await named(page, "payroll").click();
  await settled(page);
  await expect(page.getByTestId("chat-main")).toContainText("payroll");
  await expect(page.getByTestId("chat-composer").getByRole("textbox")).toHaveValue("");
  await expect(page.getByTestId("chat-composer-left")).toHaveCount(0);
});

for (const [when, between] of [
  ["at once", false],
  ["after a report without it", true],
] as const) {
  test(`[TC-PDCOORD-328] what was being written to a session with nothing said stays with it, as its id goes to another ${when}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 820 });
    await page.clock.install();
    await page.addInitScript(() => void Object.assign(window, { hostAtFirst: { sessions: [["$40", "quiet"]] } }));
    const server = await open(page, `${CHATS}?session=${HOST}/tmux/$40`);
    await ready(page);
    const main = page.getByTestId("chat-main");
    await expect(main).toContainText("quiet");
    await page.getByTestId("chat-composer").getByRole("textbox").fill("for the one that ran 🙂");
    if (between) {
      await report(page, null);
      await settled(page);
      await expect(page.getByTestId("chat-composer-left").getByRole("textbox")).toHaveValue("for the one that ran 🙂");
    }
    await report(page, "$40", "payroll", 2);
    await settled(page);
    await expect(main.getByTestId("chat-ended")).toBeVisible();
    await expect(main).toContainText("quiet");
    await expect(page.getByTestId("chat-composer-left").getByRole("textbox")).toHaveValue("for the one that ran 🙂");
    await expect(page.getByTestId("chat-composer")).toHaveCount(0);
    // The next one says something: its row is not the chat that is open, and a press on it opens that one, which got nothing.
    server.start("$40", "payroll");
    await settled(page);
    await expect(named(page, "payroll")).toBeVisible();
    await expect(chosen(page)).toHaveCount(0);
    await expect(main).toContainText("quiet");
    await named(page, "payroll").click();
    await expect(main).toContainText("payroll");
    await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("payroll");
    await expect(page.getByTestId("chat-composer").getByRole("textbox")).toHaveValue("");
    await expect(page.getByTestId("chat-composer-left")).toHaveCount(0);
  });
}

test("[TC-PDCOORD-328] with nothing left in the box, the next session with the id is the one that is open", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  await page.addInitScript(() => void Object.assign(window, { hostAtFirst: { sessions: [["$40", "quiet"]] } }));
  await open(page, `${CHATS}?session=${HOST}/tmux/$40`);
  const main = page.getByTestId("chat-main");
  await expect(main).toContainText("quiet");
  await report(page, "$40", "payroll", 2);
  await settled(page);
  await expect(main).toContainText("payroll");
  await expect(main.getByTestId("chat-ended")).toHaveCount(0);
});

test("[TC-PDCOORD-325] the address of a session its host does not run says so, and offers no box for a note", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page, `${CHATS}?session=${HOST}%2Ftmux%2F%249999`);
  await expect(page.getByTestId("chat-list-notice")).toHaveText(en.conversationNav.gone);
  await expect(page).toHaveURL(/conversations$/);
  await expect(page.getByTestId("chat-composer")).toHaveCount(0);
  // One that ended with AI messages alone has no session under its id either: its row opens it still.
  const { sessionKey } = server.rows.find((one) => one.name === "migrate")!;
  await page.goto(`${CHATS}?session=${HOST}%2Ftmux%2F${encodeURIComponent(sessionKey)}`);
  await expect(page.getByTestId("chat-list-notice")).toHaveText(en.conversationNav.gone);
  await named(page, "migrate").click();
  await expect(page.getByTestId("chat-main").getByTestId("chat-message")).toHaveCount(2);
  await expect(page.getByTestId("chat-list-notice")).toHaveCount(0);
});

for (const [when, at, name] of [
  ["its host is away", { online: false }, "$9999"],
  ["the hosts cannot be read", { stale: true }, "$9999"],
  ["only the next read of the hosts has it", { next: ["$9999", "fresh"] }, "fresh"],
] as const) {
  test(`[TC-PDCOORD-325] a session with nothing said is not called gone while ${when}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 820 });
    await page.addInitScript((said) => void Object.assign(window, { hostAtFirst: said }), at);
    await open(page, `${CHATS}?session=${HOST}%2Ftmux%2F%249999`);
    await expect(page.getByTestId("chat-main").getByTestId("chat-head")).toContainText(name);
    await expect(page.getByTestId("chat-composer")).toBeVisible();
    await expect(page.getByTestId("chat-list-notice")).toHaveCount(0);
  });
}

test("[TC-PDCOORD-256] [TC-PDCOORD-315] a session that ended with AI messages alone opens from its row, named by its chat", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = await open(page);
  await ready(page);
  await named(page, "migrate").click();
  const main = page.getByTestId("chat-main");
  await expect(main.getByTestId("chat-ended")).toBeVisible();
  await expect(main.getByTestId("chat-message")).toHaveCount(2);
  await expect(main).toContainText("I checked all 14 moved tables.");
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("migrate");
  // Its id alone is another session's by now: the address, and a reload with it, name the chat.
  expect(new URL(page.url()).searchParams.get("chat")).toBe(server.rows.find((one) => one.name === "migrate")!.chat);
  await page.reload();
  await expect(main.getByTestId("chat-message")).toHaveCount(2);
  await expect(main.getByTestId("chat-head")).toContainText("migrate");
  await expect(main.getByTestId("chat-ended")).toBeVisible();
});

test("[TC-PDCOORD-315] a press on that row wins while the address is on its way to the end", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, ISSUES);
  await ready(page);
  await page.evaluate(() => Object.assign(window, { moveTakes: 1_000 }));
  server.end("$1");
  server.start("$1", "payroll");
  await fire(page, "conversations");
  await expect(named(page, "payroll")).toBeVisible();
  await named(page, "payroll").click();
  await page.waitForTimeout(1_500);
  await expect(chosen(page).getByTestId("chat-row-name")).toHaveText("payroll");
  await expect(page.getByTestId("chat-main")).toContainText("payroll");
  expect(ended(page)).toBeNull();
});

test("[TC-PDCOORD-276] a message is told as a notice unless the row of its session is on screen", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, `${CHATS}?notices`);
  await ready(page);
  await arrive(page, server, "$2", "beside the list");
  await expect(named(page, "deploy").getByTestId("chat-row-preview")).toHaveText("beside the list");
  await expect(notice(page, "beside the list")).toHaveCount(0);
  // Its row is there, far below what the column shows.
  await expect(named(page, "batch-10")).not.toBeInViewport();
  await arrive(page, server, "$110", "from far below");
  await expect(notice(page, "from far below")).toBeVisible();
  await page.getByTestId("chat-list-hide").click();
  await arrive(page, server, "$2", "with the column put away");
  await expect(notice(page, "with the column put away")).toBeVisible();
});

test("[TC-PDCOORD-276] Open on a notice leads out of a new conversation, also to the session underneath", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.clock.install();
  const server = await open(page, `${CHATS}?notices`);
  await ready(page);
  for (const text of ["to another session", "to the one underneath"]) {
    await page.getByTestId("chat-list-new").click();
    await expect(heading(page)).toBeVisible();
    // Its row is out of sight: a notice tells it.
    await list(page).evaluate((box) => (box.scrollTop = box.scrollHeight));
    await arrive(page, server, "$2", text);
    await notice(page, text).getByRole("button", { name: en.chatNotice.open }).click();
    await expect(heading(page)).toHaveCount(0);
    await expect(page.getByTestId("chat-view")).toHaveAttribute("data-session", "$2");
  }
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("[TC-PDCOORD-230] [TC-PDCOORD-301] the list and the chat are one column each, and Back returns to the same row and place", async ({ page }) => {
    await open(page);
    await ready(page);
    await list(page).evaluate((box) => (box.scrollTop = 500));
    const row = named(page, "batch-05");
    await row.scrollIntoViewIfNeeded();
    const top = await list(page).evaluate((box) => box.scrollTop);
    await row.click();
    await expect(page.getByTestId("chat-view")).toBeVisible();
    await expect(page.getByTestId("chat-list-column")).toBeHidden();
    await page.getByTestId("chat-back").click();
    await expect(page.getByTestId("chat-view")).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(await list(page).evaluate((box) => box.scrollTop)).toBe(top);
    // The browser's own Back does the same.
    await row.click();
    await page.goBack();
    await expect(row).toBeVisible();
    await expect(page.getByTestId("chat-view")).toHaveCount(0);
  });

  test("[TC-PDCOORD-276] a message is told as a notice while a new conversation hides the list", async ({ page }) => {
    await page.clock.install();
    const server = await open(page, `${CHATS}?notices`);
    await ready(page);
    await page.getByTestId("chat-list-menu").click();
    await page.getByTestId("chat-list-menu-new").click();
    await expect(heading(page)).toBeVisible();
    await arrive(page, server, "$2", "behind the form");
    await expect(notice(page, "behind the form")).toBeVisible();
  });

  test("[TC-PDCOORD-315] Back from a session that ended meanwhile is the one step it was", async ({ page }) => {
    await page.clock.install();
    const server = await open(page);
    await ready(page);
    await named(page, "issues").click();
    await expect(page.getByTestId("chat-view")).toBeVisible();
    server.end("$1");
    await report(page, null);
    await settled(page);
    await expect.poll(() => ended(page)).not.toBeNull();
    await page.getByTestId("chat-back").click();
    await expect(page.getByTestId("chat-view")).toHaveCount(0);
    // The chat's own step was left, not turned into a second one of the list.
    await page.goForward();
    await expect(page.getByTestId("chat-view")).toBeVisible();
  });

  test("[TC-PDCOORD-300] a new conversation is in the list's menu, and Back leaves it", async ({ page }) => {
    await open(page);
    await ready(page);
    await page.getByTestId("chat-list-menu").click();
    await page.getByTestId("chat-list-menu-new").click();
    await expect(page.getByRole("heading", { name: copy.newChat }).first()).toBeVisible();
    await page.getByTestId("chat-back").click();
    await expect(items(page).first()).toBeVisible();
  });
});

test("[TC-PDCOORD-302] reading, no chats, nothing found and could not read are four sentences", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const server = new ListServer();
  server.delay.add("");
  await open(page, CHATS, server);
  await expect(page.getByTestId("chat-list-reading")).toHaveText(copy.reading);
  await expect.poll(() => server.held.has("")).toBe(true);
  server.rows = [];
  server.held.get("")!();
  await expect(page.getByTestId("chat-list-none")).toContainText(copy.none);
  await expect(page.getByTestId("chat-list-none")).toContainText(copy.noneHint);
  server.delay.clear();
  await page.getByTestId("chat-list-search").fill("zzz");
  await expect(page.getByTestId("chat-list-nothing")).toHaveText("No chat has “zzz”.");
  server.down = true;
  await page.getByTestId("chat-list-search").fill("");
  await expect(page.getByTestId("chat-list-failed")).toHaveText(copy.failed);
  server.down = false;
  await page.getByTestId("chat-list-retry").click();
  await expect(page.getByTestId("chat-list-none")).toBeVisible();
});

for (const [name, size] of [["320px phone", { width: 320, height: 568 }], ["232px column", { width: 700, height: 820 }]] as const) {
  test(`[TC-PDCOORD-303] the two lines share a left edge and nothing at the right is cut, ${name}`, async ({ page }) => {
    await page.setViewportSize(size);
    await open(page);
    await ready(page);
    await expect(named(page, LONG_NAME)).toHaveCount(1);
    const faults = await items(page).evaluateAll((all) => all.flatMap((one) => {
      const row = one.getBoundingClientRect();
      const box = (id: string) => one.querySelector<HTMLElement>(`[data-testid='${id}']`);
      const found: string[] = [];
      const [title, preview, time, count] = [box("chat-row-name")!, box("chat-row-preview")!, box("chat-row-time")!, box("chat-row-count")];
      if (Math.abs(title.getBoundingClientRect().left - preview.getBoundingClientRect().left) > 0.5) found.push("left");
      for (const part of [time, count].filter(Boolean) as HTMLElement[]) {
        const rect = part.getBoundingClientRect();
        if (rect.right > row.right + 0.5 || part.scrollWidth > part.clientWidth + 1) found.push(`${part.dataset.testid} cut`);
      }
      if (row.right > (one.closest("[data-testid='chat-list']") as HTMLElement).getBoundingClientRect().right + 0.5) found.push("row wide");
      return found.map((fault) => `${title.textContent}: ${fault}`);
    }));
    expect(faults).toEqual([]);
    expect(await list(page).evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
    await expect(page.getByTestId("chat-list-column")).toHaveCSS("width", name.startsWith("232") ? "232px" : "320px");
  });
}

test("[TC-PDCOORD-311] the list is 372px from 1200px, and below that leaves the chat at least 480px", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await open(page);
  await ready(page);
  const widths = () => page.evaluate(() => [
    document.querySelector('[data-testid="chat-list-column"]')!.getBoundingClientRect().width,
    document.querySelector('[data-testid="chat-main"]')!.getBoundingClientRect().width,
  ]);
  for (const [width, column] of [[1440, 372], [1200, 372], [900, 364], [800, 264], [700, 232]] as const) {
    await page.setViewportSize({ width, height: 820 });
    // The shell's rail takes 56px of the window.
    expect(await widths()).toEqual([column, width - 56 - column]);
  }
});

test("[TC-PDCOORD-303] the column can be put away on a wide window, and brought back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  await open(page);
  await ready(page);
  await page.getByTestId("chat-list-hide").click();
  await expect(page.getByTestId("chat-list-column")).toHaveCount(0);
  await page.getByTestId("chat-list-show").click();
  await expect(items(page).first()).toBeVisible();
});

test("[TC-PDCOORD-293] the entry says how many sessions have something unseen", async ({ page }) => {
  await open(page, `${CHATS}?entry`);
  await expect(page.getByTestId("all-notes-link")).toHaveAttribute("href", CHATS);
  await expect(page.getByTestId("all-notes-unseen")).toContainText("4");
});
