import { expect, test, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import type { Outgoing } from "../../src/lib/conversations/model";
import { Server } from "./fixtures";

const words = english.chat.outgoing;
const LONG = `${"y".repeat(200)} 🚀\nsecond line\n\nfourth 🙂`;
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 25, 5, minute)).toISOString();
const one = (id: string, text: string, over: Partial<Outgoing> = {}): Outgoing => ({ id, text, createdAt: at(10), state: "waiting", code: null, until: null, mine: true, ...over });

const rows = (page: Page) => page.getByTestId("chat-outgoing-row");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const box = (page: Page) => page.getByTestId("chat-composer").getByRole("textbox");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const fire = (page: Page) => page.evaluate(() => (window as never as { chat: { fire(kind: string): void } }).chat.fire("conversations"));
/** What the host reports of the session. */
const reports = (page: Page, state: string) => page.evaluate((now) => (window as never as { chat: { activity(state: string): void } }).chat.activity(now), state);

/** The fixtures' server with the prompts it holds: the newest chat takes them while it works. */
async function open(page: Page, waiting: Outgoing[] = [], query = "", size = { width: 420, height: 820 }) {
  const server = new Server();
  const newest = server.chats[0]!;
  Object.assign(newest.summary, { state: "busy", takesPrompts: true });
  const held = { outgoing: waiting, removeStatus: 200, loseRemoval: false, loseAnswer: false, full: false, refuse: "", sends: 0, removed: [] as string[] };
  await page.setViewportSize(size);
  await server.serve(page);
  await page.route(/\/api\/conversations\/chat-b(\/send|\/outgoing\/[^/]+)?(\?.*)?$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "DELETE") {
      const id = path.split("/").at(-1)!;
      held.removed.push(id);
      if (held.removeStatus !== 200) return route.fulfill({ status: held.removeStatus, json: { success: false, error: { code: "CONVERSATION_BUSY", message: "no" } } });
      held.outgoing = held.outgoing.filter((each) => each.id !== id);
      if (held.loseRemoval) return route.abort("connectionreset");
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/send") && held.full) return route.fulfill({ status: 409, json: { success: false, error: { code: "CONVERSATION_QUEUE_FULL", message: "no" } } });
    if (path.endsWith("/send") && held.refuse) return route.fulfill({ status: 409, json: { success: false, error: { code: held.refuse, message: "no" } } });
    if (path.endsWith("/send")) {
      const asked = request.postDataJSON() as { text: string; requestId: string };
      const stored = one(`sent-${(held.sends += 1)}`, asked.text, { requestId: asked.requestId });
      held.outgoing.push(stored);
      if (held.loseAnswer) return route.abort("connectionreset");
      return route.fulfill({ status: 202, json: { dispatch: { id: "d1", status: "queued", code: null, sentAt: null }, outgoing: stored } });
    }
    return route.fulfill({ json: { conversation: newest.summary, messages: newest.messages.slice(-100), next: null, outgoing: held.outgoing } });
  });
  await page.goto(`/?activity=busy&${query}`);
  await expect(page.getByTestId("chat-thread")).toHaveAttribute("data-chat-state", "shown");
  /** The record has the prompt now: it leaves the list in the same answer. */
  const record = (id: string): void => {
    const gone = held.outgoing.find((each) => each.id === id)!;
    held.outgoing = held.outgoing.filter((each) => each.id !== id);
    newest.messages.push({ id: `rec-${id}`, role: "user", text: gone.text, createdAt: at(20) });
  };
  return { server, newest, held, record };
}

test("[TC-PDCOORD-350] [TC-PDCOORD-351] sent while the AI works: waiting, delivered, then the record's, once in every frame", async ({ page }) => {
  const { held, record } = await open(page);
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.queuedBusy);
  await box(page).fill("Run the tests again");
  await button(page, "Send to AI").click();
  await expect(box(page)).toHaveValue("");
  await expect(row(page, "Run the tests again")).toContainText(words.waiting);
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.queuedBehind);
  // Counted at every frame from here on.
  await page.evaluate(() => {
    const seen = new Set<number>();
    Object.assign(window, { seen });
    const count = (): void => {
      const all = document.querySelectorAll('[data-testid="chat-outgoing-row"] p.whitespace-pre-wrap, [data-testid="chat-message"][data-role="user"] p');
      seen.add([...all].filter((each) => each.textContent === "Run the tests again").length);
      requestAnimationFrame(count);
    };
    count();
  });
  held.outgoing[0]!.state = "delivered";
  await fire(page);
  await expect(row(page, "Run the tests again")).toContainText(words.delivered);
  await expect(button(page, words.withdraw)).toHaveCount(0);
  record("sent-1");
  await fire(page);
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('[data-testid="chat-message"][data-role="user"]').last()).toContainText("Run the tests again");
  expect(await page.evaluate(() => [...(window as never as { seen: Set<number> }).seen])).toEqual([1]);
});

test("[TC-PDCOORD-350] a failed one says why and an uncertain one has no way to be sent again", async ({ page }) => {
  const { held } = await open(page, [one("a", "first"), one("b", "second"), one("c", "third", { state: "failed" })]);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId("chat-outgoing-announced")).toHaveText("");
  Object.assign(held.outgoing[0]!, { state: "failed", code: "QUEUE_EXPIRED" });
  held.outgoing[1]!.state = "uncertain";
  await fire(page);
  const failed = row(page, "first");
  await expect(failed).toContainText(words.failed);
  await expect(failed).toContainText(words.expired);
  await expect(failed).not.toContainText("QUEUE");
  await expect(failed.getByRole("button")).toHaveText([words.reuse, words.remove]);
  await expect(row(page, "second")).toContainText(words.uncertain);
  await expect(row(page, "second").getByRole("button")).toHaveText([words.remove]);
  await expect(page.getByTestId("chat-outgoing-announced")).toHaveText(`${words.failed} ${words.uncertain}`);
  await failed.getByRole("button", { name: words.reuse }).click();
  await expect(box(page)).toHaveValue("first");
  await expect(failed).toHaveCount(0);
  const third = row(page, "third");
  await expect(third.getByRole("button", { name: words.reuse })).toBeDisabled();
  await expect(third).toContainText(words.boxTaken);
  await third.getByRole("button", { name: words.remove }).click();
  await expect(rows(page)).toHaveCount(1);
});

test("[TC-PDCOORD-350] [TC-PDCOORD-352] withdraws, says when it is too late, and keeps what is written", async ({ page }) => {
  const { held } = await open(page, [one("a", "first"), one("b", "second"), one("c", "theirs", { mine: false })]);
  await expect(row(page, "theirs").getByRole("button")).toHaveCount(0);
  held.removeStatus = 409;
  await row(page, "first").getByRole("button", { name: words.withdraw }).click();
  await expect(row(page, "first")).toContainText(words.tooLate);
  held.removeStatus = 200;
  await row(page, "first").getByRole("button", { name: words.withdraw }).click();
  await expect(box(page)).toHaveValue("first");
  await expect(rows(page)).toHaveCount(2);
  await row(page, "second").getByRole("button", { name: words.withdraw }).click();
  await expect(box(page)).toHaveValue("first");
  await expect(row(page, "second")).toContainText(words.withdrawn);
  expect(held.removed).toEqual(["a", "a", "b"]);
  // The button goes with its row: the focus stays in the chat.
  await row(page, "second").getByRole("button", { name: words.remove }).press("Enter");
  await expect(row(page, "second")).toHaveCount(0);
  await expect(page.getByTestId("chat-thread")).toBeFocused();
});

test("[TC-PDCOORD-350] says why in words, and an unknown reason is not shown as a code", async ({ page }) => {
  const { outgoing } = english.chat;
  const said: Array<[Outgoing["state"], string, string]> = [
    // The first says what the session is at, the others wait for it.
    ["waiting", "INLET_LATER", outgoing.working],
    ["waiting", "INLET_LATER", ""],
    ["waiting", "HOST_OFFLINE", english.chatComposer.hostOffline],
    ["waiting", "INLET_GONE", outgoing.notTaking],
    ["failed", "SESSION_GONE", outgoing.sessionEnded],
    ["failed", "CONVERSATION_ACCESS_LOST", outgoing.accessLost],
    ["failed", "AUTOMATION_PAUSED", outgoing.automationOff],
    ["failed", "CONVERSATION_CHANGED", outgoing.changed],
    ["failed", "SESSION_LEASED", english.conversations.leased],
    ["failed", "DISPATCH_FAILED", ""],
  ];
  await open(page, said.map(([state, code], index) => one(`r${index}`, `prompt ${index}`, { state, code })));
  for (const [index, [state, , why]] of said.entries()) {
    await expect(row(page, `prompt ${index}`).locator("time ~ span").filter({ hasNot: page.getByRole("button") })).toHaveText(why ? [outgoing[state], why] : [outgoing[state]]);
  }
});

test("[TC-PDCOORD-352] with too many waiting the words stay in the box and the line says so", async ({ page }) => {
  const { held } = await open(page, [one("a", "first")]);
  held.full = true;
  await box(page).fill("one more");
  await box(page).press("Enter");
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.conversations.full);
  await expect(box(page)).toHaveValue("one more");
  await expect(rows(page)).toHaveCount(1);
});

test("[TC-PDCOORD-350] an answer that a long waiting prompt pushed out of view is not counted as seen, and one press shows it", async ({ page }) => {
  const { server, newest } = await open(page, [one("a", Array.from({ length: 70 }, (_, line) => `line ${line}`).join("\n"))]);
  const seen = () => server.asked.filter((each) => each.path.startsWith("/chat/seen")).map((each) => (each.body as { answersAt?: string }).answersAt);
  const answer = page.getByText("An answer nobody has seen.");
  const inView = () => answer.evaluate((element) => {
    const frame = document.querySelector('[data-testid="chat-thread"]')!.getBoundingClientRect();
    const { top, bottom } = element.getBoundingClientRect();
    return bottom > frame.top && top < frame.bottom;
  });
  server.unseen = { notes: 0, answers: 1 };
  newest.messages.push({ id: "bnew", role: "assistant", text: "An answer nobody has seen.", createdAt: at(20) });
  await fire(page);
  await expect(page.getByTestId("chat-fresh")).toBeVisible();
  expect(await inView()).toBe(false);
  // Longer than a look needs to be told.
  await page.waitForTimeout(1500);
  expect(seen()).not.toContain(at(20));
  await page.getByTestId("chat-fresh").click();
  await expect.poll(inView).toBe(true);
  await expect.poll(seen).toContain(at(20));
  await expect(page.getByTestId("chat-fresh")).toHaveCount(0);
});

test("[TC-PDCOORD-350] a short waiting prompt does not keep an answer from being seen", async ({ page }) => {
  const { server, newest } = await open(page, [one("a", "first")]);
  server.unseen = { notes: 0, answers: 1 };
  newest.messages.push({ id: "bnew", role: "assistant", text: "An answer in view.", createdAt: at(20) });
  await fire(page);
  await expect(page.getByText("An answer in view.")).toBeInViewport();
  await expect.poll(() => server.asked.filter((each) => each.path.startsWith("/chat/seen")).map((each) => (each.body as { answersAt?: string }).answersAt)).toContain(at(20));
});

test("[TC-PDCOORD-350] a prompt sent under the filter for notes is shown: the filter goes", async ({ page }) => {
  await open(page, []);
  await page.getByTestId("chat-filter-notes").click();
  await box(page).fill("Run the tests");
  await page.getByTestId("chat-composer").getByRole("button", { name: english.chatComposer.ai, exact: true }).click();
  await page.getByRole("button", { name: english.chatComposer.sendAi, exact: true }).click();
  await expect(box(page)).toHaveValue("");
  await expect(rows(page)).toBeInViewport();
  await expect(page.getByTestId("chat-filter-all")).toHaveAttribute("aria-pressed", "true");
});

test("[TC-PDCOORD-353] an AI that stops taking prompts: what waits stays and can be withdrawn, the box is as for any other", async ({ page }) => {
  const { newest } = await open(page, [one("a", "first")]);
  await box(page).fill("one more");
  await expect(button(page, english.chatComposer.sendAi)).toBeEnabled();
  newest.summary.takesPrompts = undefined;
  await fire(page);
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.working);
  await expect(button(page, english.chatComposer.sendAi)).toBeDisabled();
  await expect(rows(page)).toContainText(words.waiting);
  await box(page).fill("");
  await rows(page).getByRole("button", { name: words.withdraw }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("first");
});

for (const [state, hint, reason] of [
  ["busy", english.chatComposer.queuedBusy, words.working],
  ["waiting", english.chatComposer.queuedAsking, words.asking],
  ["draft", english.chatComposer.queuedDraft, english.chatComposer.queuedDraft],
] as const) {
  test(`[TC-PDCOORD-367] without a way of the CLI's own, ${state}: the box is open, and the first that waits says for what`, async ({ page }) => {
    await open(page, [], "typed");
    // The chat itself is not read again: a line begun in the terminal is nothing new in it.
    await reports(page, state);
    const line = page.getByTestId("chat-composer-line");
    await expect(line).toContainText(hint);
    for (const text of ["first", "second"]) {
      await box(page).fill(text);
      await button(page, english.chatComposer.sendAi).click();
      await expect(box(page)).toHaveValue("");
    }
    await expect(row(page, "first")).toContainText(words.waiting);
    await expect(row(page, "first")).toContainText(reason);
    await expect(row(page, "second")).toContainText(words.waiting);
    await expect(row(page, "second")).not.toContainText(reason);
    await expect(line).toContainText(english.chatComposer.queuedBehind);
    // Nothing is in its way any more, and the server has not delivered it yet.
    await reports(page, "idle");
    await expect(row(page, "first")).not.toContainText(reason);
  });
}

test("[TC-PDCOORD-367] a half-written line in the terminal holds only what is typed", async ({ page }) => {
  await open(page);
  await reports(page, "draft");
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.queuedTyping);
  await box(page).fill("first");
  await button(page, english.chatComposer.sendAi).click();
  await expect(row(page, "first")).toContainText(words.waiting);
  await expect(row(page, "first")).not.toContainText(english.chatComposer.queuedDraft);
});

test("[TC-PDCOORD-367] an idle AI without a way of its own: typed right away", async ({ page }) => {
  await open(page, [], "typed");
  await reports(page, "idle");
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.aiHint);
});

test("[TC-PDCOORD-352] one that comes without its words can only be removed", async ({ page }) => {
  await open(page, [one("a", "", { state: "failed" }), one("b", "", { state: "waiting" })]);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).nth(0).getByRole("button")).toHaveText([words.remove]);
  await expect(rows(page).nth(0)).toContainText(words.failed);
  // Taking it back would bring nothing: it only keeps it from being delivered.
  await rows(page).nth(1).getByRole("button", { name: words.withdraw }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue("");
});

test("[TC-PDCOORD-352] a withdrawal whose answer is lost keeps the words and offers no way to send them again", async ({ page }) => {
  const { held } = await open(page, [one("a", "a long instruction")]);
  held.loseRemoval = true;
  const button = rows(page).getByRole("button", { name: words.withdraw });
  await button.focus();
  await button.press("Enter");
  // It reads again by itself.
  await expect(rows(page)).toContainText(words.uncertain);
  await expect(page.getByTestId("chat-thread")).toBeFocused();
  await expect(rows(page)).toContainText("a long instruction");
  await expect(rows(page).getByRole("button", { name: words.reuse })).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
});

test("[TC-PDCOORD-352] a withdrawal that the server refused leaves the focus on its button", async ({ page }) => {
  const { held } = await open(page, [one("a", "first")]);
  held.removeStatus = 500;
  const button = rows(page).getByRole("button", { name: words.withdraw });
  await button.focus();
  await button.press("Enter");
  await expect(rows(page)).toContainText(words.withdrawFailed);
  await expect(button).toBeFocused();
});

test("[TC-PDCOORD-351] the focus is not lost with the button of a prompt that was delivered meanwhile", async ({ page }) => {
  const { held, record } = await open(page, [one("a", "first"), one("b", "second")]);
  await row(page, "first").getByRole("button", { name: words.withdraw }).focus();
  held.outgoing[0]!.state = "delivered";
  await fire(page);
  await expect(row(page, "first")).toContainText(words.delivered);
  await expect(page.getByTestId("chat-thread")).toBeFocused();
  // The last one goes to the record in one step, and the whole list with it.
  record("a");
  await fire(page);
  await expect(rows(page)).toHaveCount(1);
  await rows(page).getByRole("button", { name: words.withdraw }).focus();
  record("b");
  await fire(page);
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId("chat-thread")).toBeFocused();
});

test("[TC-PDCOORD-351] with an idle AI the line says what goes first", async ({ page }) => {
  const { held, record } = await open(page, [one("a", "first")]);
  await reports(page, "idle");
  await fire(page);
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.queuedBehind);
  held.outgoing[0]!.state = "delivered";
  record("a");
  await fire(page);
  await expect(page.getByTestId("chat-composer-line")).toContainText(english.chatComposer.queuedIdle);
});

test("[TC-PDCOORD-355] a prompt whose answer was lost leaves the box once the server is seen to have it", async ({ page }) => {
  const { held } = await open(page);
  held.loseAnswer = true;
  await box(page).fill("go on");
  await box(page).press("Enter");
  await expect(row(page, "go on")).toContainText(words.waiting);
  await expect(box(page)).toHaveValue("");
  await expect(button(page, english.conversations.reviewed)).toHaveCount(0);
  await box(page).fill("and then stop");
  await expect(button(page, english.chatComposer.sendAi)).toBeEnabled();
  expect(held.sends).toBe(1);
});

test("[TC-PDCOORD-350] a filter for notes hides them, a search takes those with its words and the reading place holds", async ({ page }) => {
  const { held } = await open(page, [one("a", "findme please"), one("b", "another")]);
  const scroller = page.getByTestId("chat-thread");
  const gap = () => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  // At the end it stays at the end while a row grows.
  Object.assign(held.outgoing[1]!, { state: "uncertain" });
  await fire(page);
  await expect(row(page, "another")).toContainText(words.uncertain);
  expect(await gap()).toBeLessThan(40);
  // Further up than the end, and not so far that older messages are read.
  const up = await scroller.evaluate((element) => {
    element.scrollTop -= 200;
    element.dispatchEvent(new Event("scroll"));
    return element.scrollTop;
  });
  held.outgoing.push(one("c", "third"));
  await fire(page);
  await expect(rows(page)).toHaveCount(3);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(up);
  await page.getByTestId("chat-filter-notes").click();
  await expect(rows(page)).toHaveCount(0);
  await page.getByTestId("chat-filter-ai").click();
  await expect(rows(page)).toHaveCount(3);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-find").click();
  await page.getByTestId("chat-find-input").fill("findme");
  await expect(rows(page)).toHaveCount(1);
});

for (const [name, size] of [["panel", { width: 420, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`[TC-PDCOORD-350] pictures: ${name} ${theme}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: size, locale: "ko-KR", timezoneId: "Asia/Seoul", hasTouch: name === "phone", isMobile: name === "phone" });
      const page = await context.newPage();
      await open(page, [
        one("f", "Fix the deploy script, please", { state: "failed", code: "CONVERSATION_INACTIVE" }),
        one("a", "Run the tests again 🙂"),
        one("b", LONG),
        one("c", "When you are done, leave the result for the docs session too."),
      ], `lang=ko${theme === "dark" ? "&dark=1" : ""}`, size);
      await expect(rows(page)).toHaveCount(4);
      await expect(row(page, "Run the tests")).toContainText(korean.chat.outgoing.waiting);
      expect(await page.getByTestId("chat-thread").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      if (name === "phone") {
        for (const each of await rows(page).getByRole("button").all()) expect((await each.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/outgoing-${name}-${theme}.png` });
      await context.close();
    });
  }
}

const REASONS = [
  ["SEND_MULTILINE_UNMARKED", "multiline"],
  ["DISPATCH_DISABLED", "hostInputOff"],
  ["HOST_DISPATCH_UNSUPPORTED", "oldAgent"],
  ["DISPATCH_UNSUPPORTED", "oldAgent"],
  ["SESSION_ENGINE_UPDATE_REQUIRED", "oldEngine"],
  ["SESSION_ENGINE_NOT_RUNNING", "engineDown"],
] as const;

for (const [lang, catalog] of [["en", english], ["ko", korean]] as const) {
  for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["wide", { width: 1280, height: 900 }]] as const) {
    for (const theme of ["light", "dark"]) {
      test(`[TC-PDCOORD-381] each rare failure says why, ${lang} ${size} ${theme}`, async ({ page }) => {
        const failed = [...REASONS, ["SOMETHING_NEW", null] as const].map(([code], index) =>
          one(`f${index}`, `Prompt ${index + 1}`, { state: "failed", code }));
        await open(page, failed, `lang=${lang}${theme === "dark" ? "&dark" : ""}`, viewport);
        for (const [index, [, key]] of REASONS.entries()) await expect(row(page, `Prompt ${index + 1}`)).toContainText(catalog.chat.outgoing[key]);
        await expect(row(page, "Prompt 7")).not.toContainText("SOMETHING_NEW");
        // Nothing of the column is wider than the thread.
        expect(await page.getByTestId("chat-thread").evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
        const shots = process.env.PDMUX_SHOTS;
        if (shots) {
          await page.setViewportSize({ width: viewport.width, height: 1500 });
          await page.screenshot({ path: `${shots}/reasons-${lang}-${size}-${theme}.png` });
        }
      });
    }
  }
}

for (const [lang, catalog] of [["en", english], ["ko", korean]] as const) {
  for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["wide", { width: 1280, height: 900 }]] as const) {
    for (const theme of ["light", "dark"]) {
      const query = `lang=${lang}${theme === "dark" ? "&dark" : ""}`;
      const shot = async (page: Page, name: string): Promise<void> => {
        const shots = process.env.PDMUX_SHOTS;
        if (shots) await page.screenshot({ path: `${shots}/${name}-${lang}-${size}-${theme}.png` });
      };

      test(`[TC-PDCOORD-382] a delivered message that may have gone to another conversation says so, ${lang} ${size} ${theme}`, async ({ page }) => {
        await open(page, [one("m", "Deploy it", { state: "delivered", code: "CONVERSATION_MOVED" })], query, viewport);
        await expect(row(page, "Deploy it")).toContainText(catalog.chat.outgoing.delivered);
        await expect(row(page, "Deploy it")).toContainText(catalog.chat.outgoing.moved);
        await row(page, "Deploy it").scrollIntoViewIfNeeded();
        await shot(page, "moved");
      });

      test(`[TC-PDCOORD-381] a send that is refused at once says why under the box, ${lang} ${size} ${theme}`, async ({ page }) => {
        const { held } = await open(page, [], query, viewport);
        held.refuse = "DISPATCH_DISABLED";
        await box(page).fill("Deploy it");
        await button(page, catalog.chatComposer.sendAi).click();
        await expect(page.getByTestId("chat-composer-line")).toContainText(catalog.chat.outgoing.hostInputOff);
        await expect(box(page)).toHaveValue("Deploy it");
        await shot(page, "refused");
      });
    }
  }
}

/** The older chat ended before the newer one began, as after `/clear`; it is read once older messages are asked for. */
async function twoChats(page: Page, conversations: [string, string], query: string, viewport: { width: number; height: number }): Promise<void> {
  const server = new Server();
  server.chats.forEach((chat, index) => Object.assign(chat.summary, { conversation: conversations[index] }));
  server.chats[1]!.messages = server.chats[1]!.messages.slice(0, 30);
  await page.setViewportSize(viewport);
  await server.serve(page);
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("chat-thread")).toHaveAttribute("data-chat-state", "shown");
  const older = page.getByTestId("chat-older");
  const first = page.getByText("prompt a0: fix the issue, please.");
  await expect(async () => {
    if (await older.isVisible()) await older.click();
    await expect(first).toBeAttached({ timeout: 500 });
  }).toPass();
}

for (const [lang, catalog] of [["en", english], ["ko", korean]] as const) {
  for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["wide", { width: 1280, height: 900 }]] as const) {
    for (const theme of ["light", "dark"]) {
      test(`[TC-PDCOORD-382] one line where another conversation of the AI begins, ${lang} ${size} ${theme}`, async ({ page }) => {
        await twoChats(page, ["new", "old"], `lang=${lang}${theme === "dark" ? "&dark" : ""}`, viewport);
        const line = page.getByTestId("chat-other-conversation");
        await expect(line).toHaveCount(1);
        await expect(line).toHaveText(catalog.chat.otherConversation);
        await line.evaluate((node) => node.scrollIntoView({ block: "center" }));
        const shots = process.env.PDMUX_SHOTS;
        if (shots) await page.screenshot({ path: `${shots}/conversation-${lang}-${size}-${theme}.png` });
      });
    }
  }
}

test("[TC-PDCOORD-382] two chats of one conversation have no line between them", async ({ page }) => {
  await twoChats(page, ["same", "same"], "", { width: 420, height: 820 });
  await expect(page.getByTestId("chat-other-conversation")).toHaveCount(0);
});
