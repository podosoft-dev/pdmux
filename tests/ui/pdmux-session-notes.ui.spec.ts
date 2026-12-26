import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { text } from "../helpers/catalogue";
import { readLayout, seedSoloPane, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";
import { mockAppearance } from "../helpers/appearance";
import { mockHost, type MockHost } from "../helpers/fleet";
import { openSidebar } from "../helpers/shell";

/**
 * Session notes as a person meets them (docs/SESSION-NOTES.md): the session's menu opens its
 * chat beside the terminals; a person reads the notes there, leaves one, marks them read and turns
 * the session's notes off, all without anything typed into the terminal; and one page has every
 * session's chat. Against the real API and this worker's own session on the e2e host. What a thread
 * shows for each kind of note is `apps/web/test/chat-ui/`, and the counts `apps/web/test/chat-notice-ui/`.
 *
 * Notes are kept for days and the e2e data is reset before a run, so a note left here is not
 * cleaned up, and a test reads its own by their text; the session's notes switch is put back in a
 * `finally`.
 */

interface HostRow {
  id: string;
  online: boolean;
  enabled: boolean;
  terminal?: { nativeSessions: boolean };
  sessions?: { name: string; backend?: "native" | "tmux"; sessionId?: string; tmuxId?: string }[];
}
type Ref = { hostId: string; backend: "native" | "tmux"; sessionId?: string; tmuxId?: string };

let saved: SavedLayout | null = null;
let host: HostRow | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  host = hosts.find((row) => row.online && row.enabled) ?? null;
  test.skip(!host, "no online host for a session");
  await seedSoloPane(request, saved, workerSessionSlot(host!, "notes-pane"));
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

/** This worker's session as the notes routes name it, read from the host's list. */
async function sessionRef(request: APIRequestContext): Promise<Ref> {
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  const own = hosts.find((row) => row.id === host!.id)?.sessions?.find((session) => session.name === workerSession());
  expect(own, "the host lists this worker's session").toBeTruthy();
  const backend = own!.backend ?? "tmux";
  return backend === "native" ? { hostId: host!.id, backend, sessionId: own!.sessionId! } : { hostId: host!.id, backend, tmuxId: own!.tmuxId! };
}

async function unread(request: APIRequestContext, ref: Ref): Promise<number> {
  return ((await (await request.post("/api/notes/read", { data: ref })).json()) as { unread: number }).unread;
}

async function markAllRead(request: APIRequestContext, ref: Ref): Promise<void> {
  expect((await request.post("/api/notes/ack", { data: { ...ref, all: true } })).ok()).toBe(true);
}

async function withNotesOn(request: APIRequestContext, ref: Ref, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } finally {
    // On, and nothing unread: the worker's session is shared with the spec files after this one.
    await request.put("/api/notes/accepting", { data: { ...ref, accepting: true } });
    await markAllRead(request, ref);
  }
}

/** A host's sessions are folded under it until opened (the list remembers the fold). */
async function expand(page: Page, hostId: string): Promise<void> {
  const row = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${hostId}']`);
  if ((await row.getAttribute("data-pdmux-collapsed")) === "true") await row.locator("[data-pdmux-fold]").click();
  await expect(row).toHaveAttribute("data-pdmux-collapsed", "false");
}

async function sidebarRow(page: Page): Promise<Locator> {
  await expand(page, host!.id);
  return page.locator("[data-pdmux-sidebar]").locator(`[data-pdmux-session='${workerSession()}']`).locator("xpath=..");
}

/** This worker's session's menu, down to its chat. */
async function openChat(page: Page): Promise<Locator> {
  const row = await sidebarRow(page);
  await row.hover();
  await row.locator("[data-pdmux-session-menu]").click();
  await page.getByTestId("session-menu").getByTestId("session-menu-chat").click();
  const panel = page.getByTestId("chat-panel");
  await expect(panel).toBeVisible();
  return panel;
}

async function rect(locator: Locator): Promise<{ left: number; right: number; top: number; bottom: number; width: number; height: number }> {
  return locator.evaluate((element) => {
    const r = element.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  });
}

test.describe("[TC-PDWEB-254] a person reads and leaves a session's notes from its menu", () => {
  test("[TC-PDWEB-254] the chat beside the terminals, a note left, read, and notes turned off", async ({ page, request }) => {
    // Making this worker's session and waiting for the host to list it takes up to 45 s.
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureWorkerSession(page, request, host!);
    const ref = await sessionRef(request);
    await markAllRead(request, ref);
    await withNotesOn(request, ref, async () => {
      // Two lines, an emoji, and a word long enough to wrap anywhere: shown as written.
      const left = `rebasing src/api first ${Date.now()} \u{1f600}\nthen ${"x".repeat(180)}`;
      expect((await request.post("/api/notes", { data: { ...ref, text: left } })).status()).toBe(200);
      await ready(page, "/terminals");
      const panel = await openChat(page);
      // On the right, and nothing opened over the page.
      const box = await rect(panel);
      expect(Math.round(box.right)).toBe(1440);
      expect(box.width).toBeGreaterThanOrEqual(320);
      await expect(page.locator("[data-pdmux-popup]")).toHaveCount(0);
      const notes = panel.getByTestId("chat-note");
      const theirs = notes.last();
      await expect(theirs.getByTestId("chat-note-text")).toHaveText(left, { useInnerText: true });
      await expect(theirs).toHaveAttribute("data-side", "mine");
      await expect(theirs).toHaveAttribute("data-fate", "waiting");
      await expect(theirs.getByTestId("chat-note-status")).toContainText(text("en", "notes.notReadYet"));
      // The thread opens at its newest note.
      await expect(theirs).toBeInViewport();
      // The long word wraps inside the bubble instead of widening the panel.
      const fits = await theirs.getByTestId("chat-note-text").evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
      expect(fits, "the note's text is cut or overflows").toBe(true);
      // Opening is not reading: the count is what the session has not read.
      expect(await unread(request, ref)).toBe(1);
      await page.screenshot({ path: test.info().outputPath("panel-1440.png") });

      // Leave one: the thread follows without a reload.
      const mine = `from the panel ${Date.now()}`;
      const draft = panel.getByTestId("chat-composer").getByRole("textbox");
      const send = panel.getByTestId("chat-composer").getByRole("button", { name: text("en", "notes.send"), exact: true });
      await draft.fill(mine);
      await send.click();
      await expect(notes.last().getByTestId("chat-note-text")).toHaveText(mine);
      await expect(draft).toHaveValue("");

      // Mark all read: the notes say it was a person, and the menu item goes.
      await panel.getByTestId("chat-menu").click();
      await page.getByTestId("chat-mark-read").click();
      await expect(panel.locator("[data-testid='chat-note'][data-fate='waiting']")).toHaveCount(0);
      await expect(notes.last()).toHaveAttribute("data-fate", "marked");
      expect(await unread(request, ref)).toBe(0);
      await panel.getByTestId("chat-menu").click();
      await expect(page.getByTestId("chat-mark-read")).toHaveCount(0);

      // Off: the box says so and the server refuses a note, until it is on again.
      await page.getByTestId("chat-accepting").click();
      await expect(panel.getByTestId("chat-composer-line")).toContainText(text("en", "notes.acceptingOff"));
      await draft.fill("while off");
      await expect(send).toBeDisabled();
      const refused = await request.post("/api/notes", { data: { ...ref, text: "while off" } });
      expect(refused.status()).toBe(409);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("NOTE_TARGET_OFF");
      await page.screenshot({ path: test.info().outputPath("panel-off-1440.png") });
      await panel.getByTestId("chat-menu").click();
      await page.getByTestId("chat-accepting").click();
      await expect(send).toBeEnabled();
    });
  });

  test("[TC-PDWEB-255] past the sender's limit the box says so in the person's words", async ({ page, request }) => {
    // Making this worker's session and waiting for the host to list it takes up to 45 s.
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureWorkerSession(page, request, host!);
    // The refusal is answered as the API answers it (the route's own envelope, TC-PDCOORD-075). Ten
    // real notes would spend this person's allowance for the session for ten minutes, which the
    // phone test after this one and a rerun of the file both need.
    // The second send is refused because ten other people's notes fill the room people have (NOTE_PEOPLE_FULL).
    const refusals = [
      { code: "NOTE_RATE_LIMITED", message: "One sender may leave at most 10 notes for a session in 10 minutes.", statusCode: 429 },
      { code: "NOTE_PEOPLE_FULL", message: "This session already holds 10 notes from people. A note goes when it expires, or when the person who left it leaves a newer one.", statusCode: 409 },
    ];
    let sends = 0;
    await page.route("**/api/notes", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const error = refusals[Math.min(sends++, refusals.length - 1)]!;
      await route.fulfill({
        status: error.statusCode,
        contentType: "application/json",
        body: JSON.stringify({ success: false, error: { ...error, path: "/notes", timestamp: new Date().toISOString() } }),
      });
    });
    await ready(page, "/terminals");
    const panel = await openChat(page);
    const composer = panel.getByTestId("chat-composer");
    const draft = composer.getByRole("textbox");
    const send = composer.getByRole("button", { name: text("en", "notes.send"), exact: true });
    const line = panel.getByTestId("chat-composer-line");
    await draft.fill("one more");
    await send.click();
    await expect(line).toContainText(text("en", "notes.rateLimited"));
    // The draft stays, to send later.
    await expect(draft).toHaveValue("one more");
    await send.click();
    await expect(line).toContainText(text("en", "notes.peopleFull", { max: 10 }));
    // The longest refusal wraps inside the panel and is not cut.
    const fullBox = await rect(line);
    const panelBox = await rect(panel);
    expect(fullBox.left, "the refusal starts outside the panel").toBeGreaterThanOrEqual(panelBox.left - 0.5);
    expect(fullBox.right, "the refusal ends outside the panel").toBeLessThanOrEqual(panelBox.right + 0.5);
    expect(await line.evaluate((node) => node.scrollWidth - node.clientWidth), "the refusal is cut on the right").toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath("people-full-1440.png") });
    await expect(draft).toHaveValue("one more");
    // A draft past the length is stopped before the server, with the rule in words.
    await draft.fill("\u{1f600}".repeat(1001));
    await expect(line).toContainText(text("en", "notes.tooLong", { max: 1000 }));
    await expect(send).toBeDisabled();
    // The field stops growing and scrolls inside, and the rule stays under it on the screen.
    const field = await rect(draft);
    expect(field.height, "the draft field grew with its text").toBeLessThanOrEqual(144.5);
    const rule = await rect(line);
    expect(rule.bottom, "the rule is off the screen").toBeLessThanOrEqual(900.5);
    expect(rule.top, "the rule is above its field").toBeGreaterThanOrEqual(field.bottom - 0.5);
  });
});

/** This worker's pair of the signed-in person and its session, on the page of every exchange. */
const ownRow = (page: Page): Locator => page.getByTestId("chat-row").filter({ hasText: workerSession() });

test.describe("[TC-PDCOORD-141] every session's chat has one page under the terminals", () => {
  test("[TC-PDCOORD-141] the row under the session list opens it, the chat list takes its place, and nothing is marked read", async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureWorkerSession(page, request, host!);
    const ref = await sessionRef(request);
    await withNotesOn(request, ref, async () => {
      const words = `from the page ${Date.now()}`;
      expect((await request.post("/api/notes", { data: { ...ref, text: words } })).status()).toBe(200);
      await ready(page, "/terminals");
      await openSidebar(page);
      const entry = page.getByTestId("shell-sidebar").getByTestId("all-notes-link");
      // A fixed row, the width of the list, with its name and no count.
      await expect(entry).toHaveText(text("en", "conversationNav.title"));
      await expect(entry).toBeInViewport({ ratio: 1 });
      await entry.click();
      await expect(page).toHaveURL(/\/terminals\/conversations$/);
      await expect(page.getByTestId("chat-page")).toBeVisible();
      // The list of chats is where the session list was: the same sessions are not listed twice.
      await expect(page.getByTestId("chat-list-column")).toBeVisible();
      await expect(page.getByTestId("shell-hosts")).toHaveCount(0);
      // The terminals are where a person is: the page has no place of its own in the rail.
      const here = page.getByTestId("shell-nav").locator("[aria-current='page']");
      await expect(here).toHaveCount(1);
      await expect(here).toHaveAttribute("data-testid", "shell-nav-terminals");

      await page.getByTestId("chat-list-search").fill(words);
      await expect(ownRow(page)).toHaveCount(1);
      await ownRow(page).click();
      await expect(page.getByTestId("chat-view")).toContainText(words);
      expect(await unread(request, ref), "looking marked a note read").toBeGreaterThan(0);
      // Another note comes without opening the page again.
      const next = `${words} again`;
      expect((await request.post("/api/notes", { data: { ...ref, text: next } })).status()).toBe(200);
      await expect(page.getByTestId("chat-view")).toContainText(next);
      await page.screenshot({ path: test.info().outputPath("chats-1440.png") });
    });
  });
});

test.describe("[TC-PDWEB-257] a session the notes routes cannot name has no chat item", () => {
  test("[TC-PDWEB-257] a tmux session the host reported without its id: no item, no count", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // An agent from before tmux ids reports a session by name only; a note is never addressed by a
    // name, which can change. The other session has its id and shows the item.
    const OLD = mockHost("notes-old-agent", {
      sortOrder: 0,
      sessions: [
        { name: "named-only", backend: "tmux", attached: 0, windows: 1 },
        { name: "with-id", backend: "tmux", tmuxId: "$41", attached: 0, windows: 1 },
      ],
    });
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, zoomId: null, sidebarOpen: true, slots: [], focusId: null } });
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [OLD] satisfies MockHost[] }) : route.fallback()));
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
    const counted = { hostId: OLD.id, backend: "tmux", sessionKey: "$41", hostLabel: "notes-old-agent", name: "with-id", ended: false, endedAt: null, chat: null, notes: 3, answers: 0, waiting: null, last: null };
    await page.route((url) => url.pathname === "/api/chat/unseen", (route) => route.fulfill({ json: { sessions: [counted], asOf: new Date().toISOString() } }));
    await ready(page, "/terminals");
    await openSidebar(page);
    await expand(page, OLD.id as string);
    const list = page.locator("[data-pdmux-sidebar]");
    const withId = list.locator("[data-pdmux-session='with-id']").locator("xpath=..");
    await expect(withId.locator("[data-pdmux-chat-unread]")).toHaveAttribute("data-pdmux-chat-unread", "3");
    const named = list.locator("[data-pdmux-session='named-only']").locator("xpath=..");
    await expect(named.locator("[data-pdmux-chat-unread]")).toHaveCount(0);
    await named.hover();
    await named.locator("[data-pdmux-session-menu]").click();
    await expect(page.getByTestId("session-menu").getByTestId("session-menu-output")).toBeVisible();
    await expect(page.getByTestId("session-menu").getByTestId("session-menu-chat")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await withId.hover();
    await withId.locator("[data-pdmux-session-menu]").click();
    await expect(page.getByTestId("session-menu").getByTestId("session-menu-chat")).toContainText(text("en", "chatNotice.chat"));
  });
});

test.describe("[TC-PDWEB-256] on a phone the notes are a fingertip away in the session sheet", () => {
  const iphone = devices["iPhone 13"];
  test.use({ viewport: iphone.viewport, userAgent: iphone.userAgent, deviceScaleFactor: iphone.deviceScaleFactor, isMobile: true, hasTouch: true, locale: "ko-KR" });

  test("[TC-PDWEB-256] a 44px menu item, and the chat over the whole width", async ({ page, request, baseURL }) => {
    // Making this worker's session and waiting for the host to list it takes up to 45 s.
    test.setTimeout(120_000);
    // The browser's language does not choose the app's: the `locale` cookie does, unless the
    // account's shared appearance record names another (helpers/appearance.ts).
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await ensureWorkerSession(page, request, host!, true);
    const ref = await sessionRef(request);
    await markAllRead(request, ref);
    await withNotesOn(request, ref, async () => {
      expect((await request.post("/api/notes", { data: { ...ref, text: "check src/api before the deploy \u{1f600}" } })).status()).toBe(200);
      await ready(page, "/terminals");
      await page.getByTestId("phone-session-button").click();
      const sheet = page.getByTestId("phone-session-sheet");
      const row = sheet.locator("li").filter({ has: page.locator("[aria-current='true']") });
      await row.locator(`[data-pdmux-session-menu='${workerSession()}']`).click();
      const item = page.getByTestId("session-menu").getByTestId("session-menu-chat");
      await expect(item).toContainText(text("ko", "chatNotice.chat"));
      expect((await item.boundingBox())!.height, "the chat item is under 44px").toBeGreaterThanOrEqual(44);
      await item.click();
      // The sheet closed first.
      await expect(sheet).toHaveCount(0);
      const panel = page.getByTestId("chat-panel");
      await expect(panel).toBeVisible();
      // It slides in from below, and is measured where it ends up.
      await panel.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).then(() => undefined));
      const box = await rect(panel);
      const width = page.viewportSize()!.width;
      expect(Math.round(box.left)).toBe(0);
      expect(Math.round(box.width)).toBe(width);
      // Every control is a fingertip high, and the box is on screen.
      const send = panel.getByTestId("chat-composer").getByRole("button", { name: text("ko", "notes.send"), exact: true });
      expect((await send.boundingBox())!.height, "the send button is under 44px").toBeGreaterThanOrEqual(44);
      const composer = await rect(panel.getByTestId("chat-composer"));
      expect(composer.bottom).toBeLessThanOrEqual(page.viewportSize()!.height + 0.5);
      await page.screenshot({ path: test.info().outputPath("panel-390-ko.png") });
      await panel.getByTestId("chat-menu").click();
      for (const id of ["chat-accepting", "chat-mark-read"]) {
        expect((await page.getByTestId(id).boundingBox())!.height, `${id} is under 44px`).toBeGreaterThanOrEqual(44);
      }
    });
  });

  test("[TC-PDCOORD-141] the session sheet's last row opens every exchange, under the same tab", async ({ page, request, baseURL }) => {
    test.setTimeout(120_000);
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await ensureWorkerSession(page, request, host!, true);
    const ref = await sessionRef(request);
    await withNotesOn(request, ref, async () => {
      const words = `sheet ${Date.now()}`;
      expect((await request.post("/api/notes", { data: { ...ref, text: words } })).status()).toBe(200);
      await ready(page, "/terminals");
      await page.getByTestId("phone-session-button").click();
      const sheet = page.getByTestId("phone-session-sheet");
      const entry = sheet.getByTestId("all-notes-link");
      await expect(entry).toHaveText(text("ko", "conversationNav.title"));
      // On screen whatever the list holds, after everything else in the sheet, a fingertip high.
      await expect(entry).toBeInViewport({ ratio: 1 });
      const row = await rect(entry);
      expect(row.height).toBeGreaterThanOrEqual(44);
      expect(row.top).toBeGreaterThanOrEqual((await rect(sheet.getByTestId("phone-session-scroll"))).bottom - 0.5);
      await entry.click();
      await expect(page).toHaveURL(/\/terminals\/conversations$/);
      await expect(sheet).toHaveCount(0);
      await expect(page.locator("[data-pdmux-tab][aria-current='page']")).toHaveAttribute("data-pdmux-tab", "terminal");
      await ownRow(page).first().click();
      await expect(page.getByTestId("chat-view")).toContainText(words);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: test.info().outputPath("chat-390-ko.png") });
      await page.goBack();
      await expect(ownRow(page).first()).toBeVisible();
      await page.getByTestId("chat-list-head").getByRole("link").click();
      await expect(page).toHaveURL(/\/terminals$/);
    });
  });
});
