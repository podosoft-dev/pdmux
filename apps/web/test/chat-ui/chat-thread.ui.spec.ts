import { expect, test, type Page } from "@playwright/test";
import { contrast } from "../contrast";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import { ENDED_AT, HOST, LITERAL, Server } from "./fixtures";

const thread = (page: Page) => page.getByTestId("chat-thread");
const newLine = (page: Page) => page.getByTestId("chat-new-line");
const seen = (server: Server) => server.asked.filter((one) => one.path.startsWith("/chat/seen"));
const fire = (page: Page, kind: "notes" | "conversations") => page.evaluate((name) => (window as never as { chat: { fire(kind: string): void } }).chat.fire(name), kind);

async function open(page: Page, server: Server, query = "", size = { width: 420, height: 820 }): Promise<void> {
  await page.setViewportSize(size);
  await server.serve(page);
  await page.goto(`/?${query}`);
  await expect(thread(page)).toHaveAttribute("data-chat-state", "shown");
}

const atEnd = (page: Page): Promise<boolean> => thread(page).evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight < 40);
const scrollTo = (page: Page, share: number): Promise<void> =>
  thread(page).evaluate((box, part) => {
    box.scrollTop = (box.scrollHeight - box.clientHeight) * part;
    box.dispatchEvent(new Event("scroll"));
  }, share);

test("[TC-PDCOORD-247] [TC-PDCOORD-318] [TC-PDCOORD-410] puts what was received left and what the person and this session wrote right, each with who and whether it was read", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  const own = page.getByTestId("chat-note").filter({ hasText: "the docs session" });
  await expect(own).toHaveAttribute("data-side", "mine");
  await expect(own).toContainText("Note you left");
  await expect(own.getByTestId("chat-note-status")).toContainText("Not read yet");
  // Somebody else's note is a received one, a person's too.
  await expect(page.getByTestId("chat-note").filter({ hasText: "One sentence of a long note" })).toHaveAttribute("data-side", "received");
  const sent = page.getByTestId("chat-note").filter({ hasText: "everything above it" });
  await expect(sent).toHaveAttribute("data-side", "sent");
  // Who sent it by name, and to whom.
  await expect(sent.getByTestId("chat-note-who")).toContainText(/issues\s*to\s*docs/);
  await expect(sent).toContainText("web-02");
  await expect(sent).toContainText("note this session sent");
  await expect(sent.getByTestId("chat-note-status")).toContainText("Read");
  const received = page.getByTestId("chat-note").filter({ hasText: "The deploy is done" });
  await expect(received).toContainText("deploy");
  await expect(received).toContainText("received note");
  const [width, mine, theirs, prompt, answer] = await Promise.all([
    thread(page).boundingBox(),
    own.boundingBox(),
    sent.boundingBox(),
    page.locator('[data-testid="chat-message"][data-role="user"]').last().boundingBox(),
    page.locator('[data-testid="chat-message"][data-role="assistant"]').last().boundingBox(),
  ]);
  const middle = width!.x + width!.width / 2;
  for (const right of [mine!, prompt!, theirs!]) expect(right.x + right.width / 2).toBeGreaterThan(middle);
  for (const right of [mine!, theirs!]) expect(width!.x + width!.width - (right.x + right.width)).toBeLessThan(40);
  expect((await received.boundingBox())!.x).toBeLessThan(width!.x + 20);
  expect(answer!.x).toBeLessThan(width!.x + 20);
  await expect(page.getByTestId("chat-day")).not.toHaveCount(0);
  // Only the thread scrolls: nothing in it makes the page longer than the screen.
  expect(await page.evaluate(() => document.scrollingElement!.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
});

test("[TC-PDCOORD-248] shows a note as written and only the AI's answer as Markdown", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  const literal = page.getByTestId("chat-note-text").filter({ hasText: "stars" });
  await expect(literal).toHaveText(LITERAL);
  await expect(literal.locator("a, b, strong")).toHaveCount(0);
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]').filter({ hasText: "Both places change" });
  await expect(answer.locator("table")).toHaveCount(1);
  await expect(answer.locator("pre code")).toContainText("ValueError");
  await expect(answer.locator("a")).toHaveCount(0);
  // A long line scrolls inside the answer, never the panel.
  expect(await thread(page).evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
});

test("[TC-PDCOORD-249] filters by AI, notes and one other end, and reads older pages while filtered", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  await page.getByTestId("chat-filter-ai").click();
  await expect(page.getByTestId("chat-note")).toHaveCount(0);
  await expect(page.getByTestId("chat-message").first()).toBeVisible();
  await page.getByTestId("chat-filter-notes").click();
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  await expect(page.getByTestId("chat-note").first()).toBeVisible();
  // Older notes are read while filtered, down to the first day's.
  await expect(page.getByTestId("chat-note").filter({ hasText: "from the first day" })).toHaveCount(0);
  // A press reads until another note shows: the AI side's older pages hold older notes back until they are read.
  await expect(async () => {
    await page.getByTestId("chat-older").click({ timeout: 500 });
    await expect(page.getByTestId("chat-note").filter({ hasText: "from the first day" })).toHaveCount(1, { timeout: 500 });
  }).toPass();
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  await page.getByTestId("chat-filter-sender").click();
  await page.getByTestId("chat-sender").filter({ hasText: "docs" }).click();
  await expect(page.getByTestId("chat-filter-sender")).toContainText("docs");
  const shown = page.getByTestId("chat-note");
  await expect(shown.first()).toBeVisible();
  for (const text of await shown.allInnerTexts()) expect(text).toContain("docs");
  await page.getByTestId("chat-filter-all").click();
  await expect(page.getByTestId("chat-message").first()).toBeVisible();
});

test("[TC-PDCOORD-249] reads on for a filter whose items are all older than the first page", async ({ page }) => {
  const server = new Server();
  // Only the oldest note is left by Pat, and the newest page does not reach it.
  server.notes = server.notes.filter((one) => !one.text.startsWith("One sentence of a long note"));
  await open(page, server);
  await page.getByTestId("chat-filter-sender").click();
  await expect(page.getByTestId("chat-sender").filter({ hasText: "Pat" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-find").click();
  await page.getByTestId("chat-find-input").fill("from the first day");
  await expect(page.getByTestId("chat-nothing")).toContainText("No message read so far");
  await page.getByTestId("chat-older").click();
  await expect(page.getByTestId("chat-note")).toHaveCount(1);
});

test("[TC-PDCOORD-132] [TC-PDCOORD-254] holds the place while older messages are read and new ones come, and follows at the end", async ({ page }) => {
  const server = new Server();
  server.unseen = { notes: 1, answers: 1 };
  await open(page, server);
  expect(await atEnd(page)).toBe(true);
  await expect(newLine(page)).toHaveCount(1);
  // The newest unseen note came before the newest unseen answer: the line stands above it.
  expect(await newLine(page).evaluate((line) => line.parentElement!.textContent)).toContain("The deploy is done");

  await scrollTo(page, 0.5);
  const anchor = await thread(page).evaluate((box) => {
    const edge = box.getBoundingClientRect().top;
    const element = [...box.querySelectorAll<HTMLElement>("[data-pdmux-item]")].find((one) => one.getBoundingClientRect().bottom > edge)!;
    return { key: element.dataset.pdmuxItem!, top: element.getBoundingClientRect().top };
  });
  server.arrive();
  server.chats[0]!.messages.push({ id: "bnew", role: "assistant", text: "a new answer", createdAt: "2026-12-25T05:59:00.000Z" });
  // The server says each by its own event.
  await fire(page, "notes");
  await fire(page, "conversations");
  await expect(page.getByTestId("chat-fresh")).toHaveText("2 new messages");
  expect(await page.locator(`[data-pdmux-item="${anchor.key}"]`).evaluate((one) => one.getBoundingClientRect().top)).toBeCloseTo(anchor.top, 0);
  await expect(newLine(page)).toHaveCount(1);

  // Older messages come above what is read, and it stays where it is.
  await scrollTo(page, 0);
  const first = page.locator("[data-pdmux-item]").first();
  const held = page.locator(`[data-pdmux-item="${await first.getAttribute("data-pdmux-item")}"]`);
  const topWas = await held.evaluate((one) => one.getBoundingClientRect().top);
  const items = await page.locator("[data-pdmux-item]").count();
  await page.getByTestId("chat-older").click();
  await expect.poll(() => page.locator("[data-pdmux-item]").count()).toBeGreaterThan(items);
  await expect.poll(() => held.evaluate((one) => one.getBoundingClientRect().top)).toBeCloseTo(topWas, 0);
  expect(await atEnd(page)).toBe(false);
  await page.getByTestId("chat-fresh").click();
  await expect(page.getByTestId("chat-fresh")).toHaveCount(0);
  expect(await atEnd(page)).toBe(true);
  server.arrive({ text: "one more" });
  await fire(page, "notes");
  await expect(page.getByTestId("chat-note").filter({ hasText: "one more" })).toBeInViewport();
  await expect(page.getByTestId("chat-fresh")).toHaveCount(0);
});

test("[TC-PDCOORD-255] has the switch, mark all read, disconnect in the menu and the request to read under the unread note", async ({ page }) => {
  const server = new Server();
  await open(page, server, "terminal=1");
  const nudge = page.getByTestId("chat-nudge");
  await expect(nudge).toHaveCount(1);
  // Under that note itself, though newer messages follow it.
  expect(await nudge.evaluate((element) => element.closest("[data-pdmux-item]")?.textContent ?? "")).toContain("the docs session");
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-accepting")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("chat-accepting").click();
  await expect.poll(() => server.asked.find((one) => one.path.startsWith("/notes/accepting"))?.body).toMatchObject({ accepting: false, tmuxId: "$1" });
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-terminal").click();
  await expect(page).toHaveTitle("terminal");

  await page.getByTestId("chat-nudge-ask").click();
  await expect(nudge.locator("[data-pdmux-nudge]")).toHaveAttribute("data-pdmux-nudge", "reading");
  expect(server.asked.filter((one) => one.path === "/notes/nudge")).toHaveLength(1);

  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-disconnect").click();
  await expect(page.getByTestId("chat-disconnect-confirm")).toContainText("Stop collecting messages?");
  expect(server.asked.filter((one) => one.path.endsWith("/disconnect"))).toHaveLength(0);
  await page.getByTestId("chat-disconnect-yes").click();
  await expect(page.getByTestId("chat-disconnect-confirm")).toHaveCount(0);
  expect(server.asked.filter((one) => one.path === "/conversations/chat-b/disconnect")).toHaveLength(1);
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-disconnect")).toHaveCount(0);

  await page.getByTestId("chat-mark-read").click();
  await expect.poll(() => server.asked.filter((one) => one.path === "/notes/ack").length).toBe(1);
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-mark-read")).toHaveCount(0);
});

test("[TC-PDCOORD-255] says why the session cannot be asked now, and shows the menu without a head", async ({ page }) => {
  const server = new Server();
  await open(page, server, "head=0&activity=busy");
  await expect(page.getByTestId("chat-head")).toHaveCount(0);
  await expect(page.getByTestId("chat-nudge-ask")).toBeDisabled();
  await expect(page.getByTestId("chat-nudge")).toContainText("is working");
  const [menu, end] = await Promise.all([page.getByTestId("chat-menu").boundingBox(), page.getByTestId("filter-end").boundingBox()]);
  expect(menu!.x).toBeLessThan(end!.x);
  // On the narrowest panel the menu stays in the filters' row.
  await page.setViewportSize({ width: 320, height: 400 });
  const [row, narrow] = await Promise.all([page.getByTestId("chat-filters").boundingBox(), page.getByTestId("chat-menu").boundingBox()]);
  expect(narrow!.y + narrow!.height).toBeLessThanOrEqual(row!.y + row!.height + 1);
  expect(row!.height).toBeLessThan(50);
  expect(narrow!.x + narrow!.width).toBeLessThanOrEqual(320);
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-accepting")).toBeVisible();
});

test("[TC-PDCOORD-133] [TC-PDCOORD-256] keeps an ended session's chat and asks nothing by an id another session may have now", async ({ page }) => {
  const server = new Server();
  server.endedAt = ENDED_AT;
  await open(page, server, "ended=1");
  await expect(page.getByTestId("chat-ended")).toBeVisible();
  await expect(page.getByTestId("chat-note").first()).toBeVisible();
  await expect(page.getByTestId("chat-message").first()).toBeVisible();
  await expect(page.getByTestId("chat-nudge")).toHaveCount(0);
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-find")).toBeVisible();
  await expect(page.getByTestId("chat-accepting")).toHaveCount(0);
  await expect(page.getByTestId("chat-mark-read")).toHaveCount(0);
  for (const one of server.asked.filter((asked) => asked.path.startsWith("/chat/session") || asked.path.startsWith("/notes/session"))) expect(one.path).toContain("endedAt=");
});

test("[TC-PDCOORD-144] [TC-PDCOORD-256] closes what would reach the next session when this one ends while open", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  await expect(page.getByTestId("chat-nudge")).toHaveCount(1);
  server.endedAt = ENDED_AT;
  await fire(page, "notes");
  await expect(page.getByTestId("chat-ended")).toBeVisible();
  await expect(page.getByTestId("chat-nudge")).toHaveCount(0);
  await expect(page.getByTestId("chat-note").first()).toBeVisible();
  const before = server.asked.length;
  await fire(page, "conversations");
  await expect.poll(() => server.asked.slice(before).some((one) => one.path.startsWith("/chat/session"))).toBe(true);
  for (const one of server.asked.slice(before).filter((asked) => asked.path.startsWith("/chat/session"))) expect(one.path).toContain("endedAt=");
});

test("[TC-PDCOORD-257] shows pdmux's own sentence as a line, not as something the person wrote", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  await expect(page.getByTestId("chat-wake")).toContainText("pdmux asked the session to read its notes");
  await expect(page.getByTestId("chat-message").filter({ hasText: "unread notes" })).toHaveCount(0);
  await expect(thread(page)).not.toContainText("note list");
});

test("[TC-PDCOORD-258] shows the side it could read, says which is missing and reads it on a retry", async ({ page }) => {
  const server = new Server();
  server.down.add("ai");
  await open(page, server);
  await expect(page.getByTestId("chat-missing")).toHaveAttribute("data-missing", "ai");
  await expect(page.getByTestId("chat-missing")).toContainText("Only the notes are shown");
  await expect(page.getByTestId("chat-note").first()).toBeVisible();
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  server.down.clear();
  await page.getByTestId("chat-missing-retry").click();
  await expect(page.getByTestId("chat-missing")).toHaveCount(0);
  await expect(page.getByTestId("chat-message").first()).toBeVisible();
  // The other side, from the start: one that was read before stays on screen, and nothing is missing then.
  server.down.add("notes");
  await page.reload();
  await expect(page.getByTestId("chat-missing")).toHaveAttribute("data-missing", "notes");
  await expect(page.getByTestId("chat-missing")).toContainText("Only the AI chat is shown");
  await expect(page.getByTestId("chat-message").first()).toBeVisible();
  await expect(page.getByTestId("chat-note")).toHaveCount(0);
});

test("[TC-PDCOORD-258] says that nothing could be read, which is not the same as nothing there", async ({ page }) => {
  const server = new Server();
  server.down.add("ai").add("notes");
  await server.serve(page);
  await page.goto("/");
  await expect(thread(page)).toHaveAttribute("data-chat-state", "failed");
  await expect(thread(page)).toContainText("Could not read this chat");
  server.down.clear();
  server.notes = [];
  server.chats = [];
  await page.getByTestId("chat-retry").click();
  await expect(thread(page)).toHaveAttribute("data-chat-state", "empty");
  await expect(thread(page)).toContainText("Nothing has been said");
});

test("[TC-PDCOORD-291] says it was seen only with the end of the whole thread in a focused, visible window", async ({ page }) => {
  const server = new Server();
  server.unseen = { notes: 1, answers: 1 };
  await page.clock.install();
  await open(page, server);
  await expect.poll(() => seen(server).length).toBe(1);
  expect(seen(server)[0]!.body).toEqual({ hostId: HOST, backend: "tmux", sessionKey: "$1", notesAt: "2026-12-25T04:30:00.000Z", answersAt: "2026-12-25T04:50:00.000Z" });

  const leave = async (change: () => Promise<unknown>, back: () => Promise<unknown>, text: string, reads = true): Promise<void> => {
    await change();
    const before = seen(server).length;
    server.arrive({ text });
    await fire(page, "notes");
    if (reads) await expect(page.getByTestId("chat-note").filter({ hasText: text })).toHaveCount(1);
    // Past the pace of what is told (`SEEN_GAP_MS`): nothing is only late.
    await page.clock.fastForward(11_000);
    await page.waitForTimeout(200);
    expect(seen(server).length, text).toBe(before);
    // A hidden window reads when it is seen again.
    if (!reads) await expect(page.getByTestId("chat-note").filter({ hasText: text })).toHaveCount(0);
    await back();
    await expect.poll(() => seen(server).length, { message: `${text}: back` }).toBe(before + 1);
  };
  const windowEvent = (name: string) => page.evaluate((type) => window.dispatchEvent(new Event(type)), name);
  const visibility = (state: string) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);

  await leave(() => windowEvent("blur"), () => windowEvent("focus"), "while blurred");
  await leave(() => visibility("hidden"), () => visibility("visible"), "while hidden", false);
  await leave(() => scrollTo(page, 0.3), () => page.getByTestId("chat-fresh").click(), "while reading above");

  // A filter hides newer messages: nothing is said for them.
  await page.getByTestId("chat-filter-ai").click();
  const before = seen(server).length;
  server.arrive({ text: "hidden by the filter" });
  await fire(page, "notes");
  await page.clock.fastForward(11_000);
  await page.waitForTimeout(300);
  expect(seen(server).length).toBe(before);
  await page.getByTestId("chat-filter-all").click();
  await expect.poll(() => seen(server).length).toBe(before + 1);
});

test("[TC-PDCOORD-314] a note on screen does not say that an answer was seen which is not there yet", async ({ page }) => {
  const server = new Server();
  server.unseen = { notes: 1, answers: 1 };
  await page.clock.install();
  await open(page, server);
  await expect.poll(() => seen(server).length).toBe(1);
  // The answer is there and nothing said so yet; the note that came after it is read at once.
  const chat = server.chats[0]!;
  chat.messages.push({ id: "bnew", role: "assistant", text: "An answer nobody has seen.", createdAt: "2026-12-25T04:58:00.000Z" });
  server.arrive({ text: "came after the answer" });
  await fire(page, "notes");
  await expect(page.getByTestId("chat-note").filter({ hasText: "came after the answer" })).toHaveCount(1);
  await page.clock.fastForward(11_000);
  await expect.poll(() => seen(server).length).toBe(2);
  const upTo = (index: number) => Object.entries(seen(server)[index]!.body as Record<string, string>).filter(([key]) => /^(at|notesAt|answersAt)$/.test(key));
  expect(upTo(1).map(([key]) => key)).toEqual(["notesAt"]);
  await fire(page, "conversations");
  await expect(page.getByTestId("chat-message").filter({ hasText: "nobody has seen" })).toHaveCount(1);
  await page.clock.fastForward(11_000);
  await expect.poll(() => seen(server).length).toBe(3);
  expect(upTo(2)).toEqual([["answersAt", "2026-12-25T04:58:00.000Z"]]);
});

test("[TC-PDCOORD-316] keeps the messages while the server is away, says so in one quiet line, and takes it back by itself", async ({ page }) => {
  const server = new Server();
  await page.clock.install();
  await open(page, server);
  const line = page.getByTestId("chat-away");
  const shown = await page.getByTestId("chat-list").locator("> li").count();
  const top = await thread(page).evaluate((box) => box.scrollTop);
  // Nothing is heard of the session: the window only finds the server out of reach.
  const stale = (now: boolean) => page.evaluate((next) => (window as never as { chat: { stale(now: boolean): void } }).chat.stale(next), now);
  server.down.add("notes").add("ai");
  const now = () => page.evaluate(() => Date.now());
  const [went, refused] = [await now(), page.waitForResponse((answer) => answer.status() === 500)];
  await stale(true);
  await refused;
  await expect(line).toHaveCount(0);
  // Step by step: the answers of the server take real time, and the next try is counted from them.
  await expect.poll(async () => {
    await page.clock.runFor(500);
    return line.count();
  }, { intervals: [50], timeout: 20_000 }).toBe(1);
  expect((await now()) - went).toBeGreaterThanOrEqual(4_000);
  await expect(line).toHaveText("Updates stopped. Retrying…");
  await expect(page.getByTestId("chat-missing")).toHaveCount(0);
  await expect(thread(page)).toHaveAttribute("data-chat-state", "shown");
  await expect(page.getByTestId("chat-list").locator("> li")).toHaveCount(shown);
  // One line, quiet, and the end of the thread stays where it was read.
  expect((await line.boundingBox())!.height).toBeLessThan(24);
  expect(await contrast(line)).toBeGreaterThanOrEqual(4.5);
  expect(await line.evaluate((one) => getComputedStyle(one).color)).toBe(await page.getByTestId("chat-day").last().evaluate((one) => getComputedStyle(one).color));
  expect(await atEnd(page)).toBe(true);
  expect(await thread(page).evaluate((box) => box.scrollTop)).toBeGreaterThanOrEqual(top);
  server.arrive({ text: "while it was away" });
  server.down.clear();
  const before = await now();
  await stale(false);
  await expect(line).toHaveCount(0);
  await expect(page.getByTestId("chat-note").filter({ hasText: "while it was away" })).toHaveCount(1);
  // At once, not at the next try or the slow check.
  expect((await now()) - before).toBeLessThan(4_000);
});

for (const [name, over, shown] of [["the settings", "settings", "settings-dialog"], ["an edit panel", "panel", "edit-panel"], ["the output of a pane", "output", "terminal-history"]] as const) {
  test(`[TC-PDCOORD-291] says nothing while ${name} lies over the chat`, async ({ page }) => {
    const server = new Server();
    server.unseen = { notes: 1, answers: 1 };
    await page.clock.install();
    await open(page, server, "popups", { width: 1280, height: 820 });
    await expect.poll(() => seen(server).length).toBe(1);
    await page.evaluate((which) => (window as unknown as { popups: Record<string, () => void> }).popups[which]!(), over);
    await expect(page.getByTestId(shown)).toBeVisible();
    server.arrive({ text: "under it" });
    await fire(page, "notes");
    await expect(page.getByTestId("chat-note").filter({ hasText: "under it" })).toHaveCount(1);
    await page.clock.fastForward(11_000);
    await page.waitForTimeout(200);
    expect(seen(server).length).toBe(1);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(shown)).toHaveCount(0);
    await expect.poll(() => seen(server).length).toBe(2);
  });
}

test("[TC-PDCOORD-259] what comes while the end is on screen is announced in one short line, not read out", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  const said = page.getByTestId("chat-announced");
  await expect(said).toHaveAttribute("role", "status");
  await expect(said).toBeEmpty();
  server.arrive({ text: "a long text nobody wants read out" });
  await fire(page, "notes");
  await expect(said).toHaveText("1 new message");
});

test("[TC-PDCOORD-291] says nothing while one side could not be read", async ({ page }) => {
  const server = new Server();
  server.down.add("ai");
  await open(page, server);
  await page.waitForTimeout(300);
  expect(seen(server)).toHaveLength(0);
});

for (const dark of ["", "&dark=1"]) {
  test(`[TC-PDCOORD-130] [TC-PDCOORD-247] keeps every bubble's words readable${dark ? " in the dark" : ""}`, async ({ page }) => {
    const server = new Server();
    server.unseen = { notes: 1, answers: 0 };
    await open(page, server, dark.slice(1));
    const parts = [
      page.getByTestId("chat-note-text").filter({ hasText: "the docs session" }),
      page.getByTestId("chat-note-text").filter({ hasText: "above it" }),
      page.getByTestId("chat-note").filter({ hasText: "above it" }).getByTestId("chat-note-status"),
      page.getByTestId("chat-note").filter({ hasText: "above it" }).getByText("note this session sent"),
      page.locator('[data-testid="chat-message"][data-role="user"] p').last(),
      page.locator('[data-testid="chat-message"][data-role="user"] time').last(),
      page.getByTestId("chat-wake"),
      page.getByTestId("chat-day").last(),
      newLine(page),
    ];
    for (const [index, part] of parts.entries()) expect(await contrast(part), `part ${index}`).toBeGreaterThanOrEqual(4.5);
  });
}

test("[TC-PDCOORD-310] on a wide screen the thread stands in the column of the box; narrower, it takes the width", async ({ page }) => {
  await open(page, new Server(), "", { width: 1440, height: 900 });
  const edges = () => page.evaluate(() => {
    const of = (selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width };
    };
    return {
      thread: of('[data-testid="chat-thread"]'),
      list: of('[data-testid="chat-list"]'),
      composer: of('[data-testid="chat-composer"] > div'),
      filters: of('[data-testid="chat-filters"]'),
    };
  });
  const wide = await edges();
  expect(wide.thread.width).toBe(1440);
  expect(wide.list.width).toBe(744);
  // The scrollbar at the edge may move the thread's middle by half its width.
  expect(Math.abs(wide.list.left - wide.composer.left)).toBeLessThanOrEqual(8);
  expect(Math.abs(wide.list.right - wide.composer.right)).toBeLessThanOrEqual(8);
  expect(wide.filters.width).toBe(768);
  await page.setViewportSize({ width: 420, height: 820 });
  const narrow = await edges();
  expect(narrow.thread.width - narrow.list.width).toBeLessThanOrEqual(32 + 16);
  expect(narrow.filters.width).toBe(narrow.thread.width);
});

test("[TC-PDCOORD-131] says how long notes are kept at the start of a thread, and only there", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  const kept = page.getByTestId("chat-kept");
  const words = english.notes.kept.replace("{days}", "30");
  // Older messages can still be read, so the start is not on screen yet.
  await expect(page.getByTestId("chat-older")).toBeVisible();
  await expect(kept).toHaveCount(0);
  for (let press = 0; press < 5 && (await page.getByTestId("chat-older").count()) > 0; press += 1) {
    await page.getByTestId("chat-older").click();
    await expect(page.getByTestId("chat-older")).toBeEnabled().catch(() => undefined);
  }
  await expect(page.getByTestId("chat-older")).toHaveCount(0);
  await expect(kept).toHaveText(words);
  const [line, first] = await Promise.all([kept.boundingBox(), page.getByTestId("chat-list").boundingBox()]);
  expect(line!.y + line!.height).toBeLessThanOrEqual(first!.y);
  await page.getByTestId("chat-filter-ai").click();
  await expect(kept).toHaveCount(0);
  await page.getByTestId("chat-filter-notes").click();
  await expect(kept).toHaveText(words);
});

test("[TC-PDCOORD-131] tells an empty chat from one that could not be read, and says how long notes are kept", async ({ page }) => {
  const server = new Server();
  server.notes = [];
  server.chats = [];
  await server.serve(page);
  await page.goto("/");
  await expect(thread(page)).toHaveAttribute("data-chat-state", "empty");
  await expect(thread(page)).toContainText(english.chat.empty);
  await expect(page.getByTestId("chat-kept")).toHaveText(english.notes.kept.replace("{days}", "30"));
  server.down = new Set(["notes", "ai"]);
  await page.reload();
  await expect(thread(page)).toHaveAttribute("data-chat-state", "failed");
  await expect(thread(page)).not.toContainText(english.chat.empty);
  await expect(page.getByTestId("chat-kept")).toHaveCount(0);
});

test("[TC-PDCOORD-230] an AI's answer draws no script, picture or link, and the terminal is one press away", async ({ page }) => {
  const server = new Server();
  server.chats[0]!.messages.push({ id: "bunsafe", role: "assistant", text: "**Safe** <script>alert(1)</script> ![image](https://example.test/unsafe) [click](javascript:alert(1))", createdAt: "2026-12-25T05:59:00.000Z" });
  await open(page, server, "terminal=1");
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]').filter({ hasText: "Safe" });
  await expect(answer.locator("strong")).toHaveText("Safe");
  await expect(answer.locator("img, script, a")).toHaveCount(0);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-terminal").click();
  await expect(page).toHaveTitle("terminal");
});

test("[TC-PDCOORD-230] a reread drops the messages that expired, and all of a chat that can no longer be read", async ({ page }) => {
  const server = new Server();
  await open(page, server);
  const gone = page.getByTestId("chat-message").filter({ hasText: "Fixed. 20 lines changed." });
  await expect(gone).toBeVisible();
  server.chats[0]!.messages = server.chats[0]!.messages.filter((message) => message.id !== "bdone");
  await fire(page, "conversations");
  await expect(gone).toHaveCount(0);
  await expect(page.getByTestId("chat-message").first()).toBeAttached();
  server.chats = [];
  await fire(page, "conversations");
  await expect(page.getByTestId("chat-message")).toHaveCount(0);
  await expect(page.getByTestId("chat-note").first()).toBeVisible();
});
