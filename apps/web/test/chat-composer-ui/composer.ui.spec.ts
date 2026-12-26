import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { contrast } from "../contrast";
import { CHAT, fleet, serve, type Ask, type Fleet } from "./server";

const SEND = `/conversations/${CHAT}/send`;
const ANSWER = `/conversations/${CHAT}/answer`;

async function open(page: Page, over: Partial<Fleet> = {}, query = ""): Promise<Fleet> {
  const server = fleet(over);
  await serve(page, server);
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("chat-composer")).toBeVisible();
  return server;
}

const box = (page: Page) => page.getByTestId("chat-composer").getByRole("textbox");
const line = (page: Page) => page.getByTestId("chat-composer-line");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const feed = (page: Page) => page.evaluate(() => dispatchEvent(new Event("feed")));
const turn = async (page: Page, key: string, name: string) => {
  await page.evaluate((detail) => dispatchEvent(new CustomEvent("turn", { detail })), [key, name]);
  await expect(page.getByTestId("view")).toHaveAttribute("data-session", name);
};
const writes = (server: Fleet, path: string) => server.posts.filter((post) => post.path === path);
const ready = (page: Page) => expect(line(page)).toContainText("Typed into the terminal right away.");

const permission: Ask = { kind: "permission", id: "ask-1", text: "pytest -q tests/test_add.py", tool: "Bash", questions: [] };
const question: Ask = {
  kind: "question", id: "ask-2", text: "Which branch?",
  questions: [{ text: "Which branch should the fix go to?", multi: false, options: [{ label: "main", description: "The released line" }, { label: "next" }] }],
};

test("[TC-PDCOORD-250] each destination goes its own way and the words stay when it changes", async ({ page }) => {
  const server = await open(page);
  await ready(page);
  await box(page).fill("Run the tests again");
  await expect(button(page, "AI")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Note").click();
  await expect(box(page)).toHaveValue("Run the tests again");
  await expect(line(page)).toContainText("Not typed into the terminal.");
  await button(page, "Leave note").click();
  await expect(box(page)).toHaveValue("");
  await expect(button(page, "Note")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("view")).toHaveAttribute("data-sent", "1");
  expect(server.posts.map((post) => post.path)).toEqual(["/notes"]);
  expect(server.posts[0]!.body).toMatchObject({ tmuxId: "$3", text: "Run the tests again" });

  await button(page, "AI").click();
  await box(page).fill("And now you");
  await button(page, "Send to AI").click();
  await expect(box(page)).toHaveValue("");
  await expect(line(page)).toContainText("Delivered.");
  await expect(page.getByTestId("view")).toHaveAttribute("data-sent", "2");
  expect(server.posts.map((post) => post.path)).toEqual(["/notes", SEND]);
});

test("[TC-PDCOORD-250] a draft is each session's own and is there again on the way back", async ({ page }) => {
  await open(page);
  await ready(page);
  await box(page).fill("For the first session");
  await turn(page, "$4", "deploy");
  await expect(box(page)).toHaveValue("");
  await box(page).fill("For the second");
  await turn(page, "$3", "issues");
  await expect(box(page)).toHaveValue("For the first session");
});

test("[TC-PDCOORD-251] a session without a connected chat leaves a note and connects with consent", async ({ page }) => {
  const server = await open(page, { chat: false, connected: false });
  await expect(button(page, "Note")).toHaveAttribute("aria-pressed", "true");
  await button(page, "AI").click();
  await expect(line(page)).toContainText("No AI chat is connected to this session.");
  await box(page).fill("Hello");
  await expect(button(page, "Send to AI")).toBeDisabled();
  await button(page, "Connect AI chat").click();
  const form = page.getByTestId("chat-connect");
  await expect(form).toContainText("14 days");
  await expect(form.getByTestId("conversation-connect")).toBeDisabled();
  await form.getByRole("checkbox").click();
  await form.getByTestId("conversation-connect").click();
  await expect(form).toBeHidden();
  await ready(page);
  await expect(box(page)).toHaveValue("Hello");
  expect(writes(server, "/conversations").map((post) => post.body)).toEqual([expect.objectContaining({ sessionKey: "$3", provider: "claude" })]);
});

test("[TC-PDCOORD-251] with a connected chat the AI is the default, and without an AI none is offered", async ({ page }) => {
  await open(page);
  await expect(button(page, "AI")).toHaveAttribute("aria-pressed", "true");
  await expect(box(page)).toHaveAttribute("placeholder", "Message Claude Code");
  await page.goto("about:blank");
  await page.unrouteAll();
  await open(page, { chat: false, connected: false, ai: false });
  await expect(button(page, "Note")).toHaveAttribute("aria-pressed", "true");
  await button(page, "AI").click();
  await expect(line(page)).toContainText("No AI is running in this session.");
  await expect(button(page, "Connect AI chat")).toHaveCount(0);
});

for (const [name, over, reason] of [
  ["working", { state: "busy" }, "The AI is working."],
  ["typing in the terminal", { state: "draft" }, "Someone is typing in the terminal."],
  ["host disconnected", { hostUp: false, state: "offline", connected: false }, "The host is not connected."],
  ["automated input off", { automation: false }, "Automated input is off for this session."],
] as const) {
  test(`[TC-PDCOORD-252] ${name}: the reason stands, nothing is typed and a note can be left`, async ({ page }) => {
    const server = await open(page, over);
    await button(page, "AI").click();
    await expect(line(page)).toContainText(reason);
    await box(page).fill("Later then");
    await expect(button(page, "Send to AI")).toBeDisabled();
    await box(page).press("Enter");
    await button(page, "Note").click();
    await button(page, "Leave note").click();
    await expect(box(page)).toHaveValue("");
    expect(server.posts.map((post) => post.path)).toEqual(["/notes"]);
  });
}

test("[TC-PDCOORD-252] notes turned off and a note too long say so", async ({ page }) => {
  const server = await open(page, { muted: true });
  await button(page, "Note").click();
  await expect(line(page)).toContainText("This session takes no new notes.");
  await box(page).fill("Hi");
  await expect(button(page, "Leave note")).toBeDisabled();
  server.muted = false;
  await feed(page);
  await expect(button(page, "Leave note")).toBeEnabled();
  await box(page).fill(`${"a".repeat(1000)}🚀`);
  await expect(line(page)).toContainText("A note is at most 1000 characters.");
  await expect(button(page, "Leave note")).toBeDisabled();
});

test("[TC-PDCOORD-231] [TC-PDCOORD-252] a refusal keeps the words and an unknown delivery holds the next one until looked at", async ({ page }) => {
  const server = await open(page);
  await ready(page);
  await box(page).fill("First");
  server.state = "busy";
  await button(page, "Send to AI").click();
  await expect(line(page)).toContainText("Someone is typing or the terminal changed.");
  await expect(box(page)).toHaveValue("First");
  server.state = "idle";
  server.outcome = "lost";
  await feed(page);
  await box(page).fill("Second");
  await button(page, "Send to AI").click();
  await expect(line(page)).toContainText("Delivery is uncertain.");
  await box(page).fill("Second, again");
  await expect(button(page, "Send to AI")).toBeDisabled();
  await button(page, "I checked the terminal").click();
  await expect(button(page, "Send to AI")).toBeEnabled();
  expect(writes(server, SEND)).toHaveLength(2);
});

test("[TC-PDCOORD-252] turning away while a send is on its way neither sends again nor loses the outcome", async ({ page }) => {
  let release = () => {};
  const server = await open(page, { gate: new Promise<void>((resolve) => (release = resolve)), outcome: "uncertain" });
  await ready(page);
  await box(page).fill("Once only");
  await box(page).press("Enter");
  await expect(line(page)).toContainText("Confirming delivery");
  await turn(page, "$4", "deploy");
  await turn(page, "$3", "issues");
  await expect(line(page)).toContainText("Confirming delivery");
  await expect(box(page)).toHaveValue("Once only");
  await expect(button(page, "Send to AI")).toBeDisabled();
  await box(page).press("Enter");
  await turn(page, "$4", "deploy");
  release();
  await turn(page, "$3", "issues");
  await expect(line(page)).toContainText("Delivery is uncertain.");
  await expect(box(page)).toHaveValue("Once only");
  expect(writes(server, SEND)).toHaveLength(1);
});

test("[TC-PDCOORD-231] [TC-PDCOORD-253] an approval stands above the box and is answered there once", async ({ page }) => {
  const server = await open(page, { state: "waiting", ask: permission });
  const ask = page.getByTestId("conversation-ask");
  await expect(ask).toContainText("Claude Code is waiting for your approval");
  await expect(ask).toContainText(permission.text);
  const [above, below] = [await ask.boundingBox(), await page.getByTestId("chat-composer").boundingBox()];
  expect(above!.y + above!.height).toBeLessThanOrEqual(below!.y + 1);
  await button(page, "AI").click();
  await expect(line(page)).toContainText("Answer the AI's request above");
  await ask.getByRole("button", { name: "Approve" }).click();
  await expect(ask.getByRole("button", { name: "Approve" })).toBeDisabled();
  expect(writes(server, ANSWER).map((post) => post.body)).toEqual([expect.objectContaining({ askId: "ask-1", decision: "approve" })]);
  expect(writes(server, SEND)).toHaveLength(0);
});

test("[TC-PDCOORD-231] [TC-PDCOORD-253] a question takes a choice or own words", async ({ page }) => {
  const server = await open(page, { state: "waiting", ask: question });
  const ask = page.getByTestId("conversation-ask");
  await expect(ask).toContainText("Claude Code has a question");
  await ask.getByRole("textbox").fill("a new branch");
  await ask.getByRole("button", { name: "Answer" }).click();
  await expect.poll(() => writes(server, ANSWER).length).toBe(1);
  expect(writes(server, ANSWER)[0]!.body).toMatchObject({ askId: "ask-2", text: "a new branch" });
  server.ask = { ...question, id: "ask-3" };
  await feed(page);
  await ask.getByRole("button", { name: "next" }).click();
  await expect.poll(() => writes(server, ANSWER).length).toBe(2);
  expect(writes(server, ANSWER)[1]!.body).toMatchObject({ askId: "ask-3", choice: 2 });
});

test("[TC-PDCOORD-231] [TC-PDCOORD-253] what cannot be answered here leads to the terminal, where it is not beside", async ({ page }) => {
  await open(page, { state: "waiting", provider: "codex", ask: permission });
  const ask = page.getByTestId("conversation-ask");
  await ask.getByRole("button", { name: "Open terminal" }).click();
  await expect(page.getByTestId("view")).toHaveAttribute("data-terminal", "$3");
  await page.goto("/?beside");
  await expect(ask).toContainText("Check the full request and respond in the terminal.");
  await expect(ask.getByRole("button")).toHaveCount(0);
});

test("[TC-PDCOORD-253] on the smallest screen the question scrolls and the box, switch and button stay whole", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 400 });
  const many: Ask = { ...question, questions: [{ text: "Which one? ".repeat(30), multi: false, options: Array.from({ length: 8 }, (_, at) => ({ label: `Choice ${at}`, description: "What it does, in a sentence." })) }] };
  await open(page, { state: "waiting", ask: many });
  await box(page).fill(Array.from({ length: 12 }, (_, at) => `line ${at}`).join("\n"));
  const ask = page.getByTestId("conversation-ask");
  await expect(ask).toBeVisible();
  expect((await ask.boundingBox())!.height).toBeLessThanOrEqual(400 * 0.45 + 1);
  expect(await ask.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  // It is shown from its top, and nothing in it shrinks: an option holds both of its lines.
  expect(await ask.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(ask.locator("h3")).toBeInViewport({ ratio: 1 });
  const squeezed = await ask.getByRole("button").filter({ hasText: "Choice" }).evaluateAll((options) =>
    options.filter((option) => {
      const outer = option.getBoundingClientRect();
      const outside = [...option.querySelectorAll("span")].some((text) => {
        const inner = text.getBoundingClientRect();
        return inner.top < outer.top - 0.5 || inner.bottom > outer.bottom + 0.5;
      });
      return outside || option.scrollHeight > option.clientHeight;
    }).length,
  );
  expect(squeezed).toBe(0);
  // Where everything would fit, the question still takes no more than its share.
  await page.setViewportSize({ width: 390, height: 640 });
  expect((await ask.boundingBox())!.height).toBeLessThanOrEqual(640 * 0.45 + 1);
  await page.setViewportSize({ width: 320, height: 400 });
  for (const part of [box(page), button(page, "AI"), button(page, "Send to AI")]) {
    const rect = (await part.boundingBox())!;
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.y + rect.height).toBeLessThanOrEqual(400);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
  }
});

test("[TC-PDCOORD-256] an ended session closes the box, and the next one of its tmux id finds no words", async ({ page }) => {
  const server = await open(page);
  await ready(page);
  await box(page).fill("Never sent");
  server.ended = true;
  await feed(page);
  await expect(page.getByTestId("chat-composer-ended")).toHaveText("This session ended. Nothing more can be sent.");
  await expect(page.getByTestId("chat-composer")).toHaveCount(0);
  await expect(page.getByTestId("view")).toContainText("Message 0");
  server.ended = false;
  await turn(page, "$4", "deploy");
  await turn(page, "$3", "issues");
  await expect(box(page)).toHaveValue("");
});

test("[TC-PDCOORD-321] what was in the box as the session ended stays to be read and copied, and is not in the next one's", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void Object.assign(window, { copied: text }) } }));
  const server = await open(page);
  await ready(page);
  const text = `Check the coupon total.\n${"One more line of a long note.\n".repeat(30)}🚀`;
  await box(page).fill(text);
  server.ended = true;
  await feed(page);
  await expect(page.getByTestId("chat-composer-ended")).toHaveText("This session ended. Nothing more can be sent.");
  const left = page.getByTestId("chat-composer-left");
  const words = left.getByRole("textbox", { name: "Left in the box" });
  await expect(words).toHaveValue(text);
  await expect(words).toHaveAttribute("readonly", "");
  // Under the line that says it ended, scrolled in its own box, whole on the smallest screen.
  await page.setViewportSize({ width: 320, height: 400 });
  const [line, frame] = [(await page.getByTestId("chat-composer-ended").boundingBox())!, (await left.boundingBox())!];
  expect(frame.y).toBeGreaterThanOrEqual(line.y + line.height - 1);
  expect(frame.y + frame.height).toBeLessThanOrEqual(400);
  expect(await words.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await left.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(left.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as never as { copied: string }).copied)).toBe(text);
  expect(server.posts).toEqual([]);
  // The next session with the id has a box of its own, without a word of it.
  server.ended = false;
  await turn(page, "$4", "deploy");
  await turn(page, "$3", "payroll");
  await expect(box(page)).toHaveValue("");
  await expect(left).toHaveCount(0);
});

test("[TC-PDCOORD-321] an ended session with nothing in the box shows only that it ended", async ({ page }) => {
  const server = await open(page);
  await ready(page);
  server.ended = true;
  await feed(page);
  await expect(page.getByTestId("chat-composer-ended")).toBeVisible();
  await expect(page.getByTestId("chat-composer-left")).toHaveCount(0);
});

for (const [lang, words] of [["ko", ko], ["en", en]] as const) {
  test(`[TC-PDCOORD-321] a note says that it has 24 hours to be read, on two lines at most at 320px (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await open(page, {}, `lang=${lang}`);
    await page.getByTestId("chat-composer").getByRole("group").getByRole("button").nth(1).click();
    const hint = line(page).locator("span");
    await expect(hint).toHaveText(words.chatComposer.noteHint);
    await expect(hint).toContainText("24");
    const lines = await hint.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    expect(lines).toBeLessThanOrEqual(2);
  });
}

test("[TC-PDCOORD-259] Enter sends, Shift+Enter breaks the line and composing or a held key sends nothing", async ({ page }) => {
  const server = await open(page);
  await ready(page);
  const one = (await box(page).boundingBox())!.height;
  await box(page).fill("First line");
  await box(page).press("Shift+Enter");
  await box(page).pressSequentially("second");
  await expect(box(page)).toHaveValue("First line\nsecond");
  expect((await box(page).boundingBox())!.height).toBeGreaterThan(one);
  for (const init of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await box(page).evaluate((element, more) => element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...more })), init);
  }
  expect(server.posts).toEqual([]);
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  expect(writes(server, SEND).map((post) => post.body.text)).toEqual(["First line\nsecond"]);
});

for (const dark of [false, true]) {
  test(`[TC-PDCOORD-253] the question and the line under the box are readable (${dark ? "dark" : "light"})`, async ({ page }) => {
    await open(page, { state: "waiting", ask: permission }, dark ? "dark" : "");
    const ask = page.getByTestId("conversation-ask");
    for (const text of [ask.locator("h3"), ask.getByText(permission.text), line(page).locator("span")]) {
      expect(await contrast(text)).toBeGreaterThanOrEqual(4.5);
    }
  });
}

/** `SHOTS=<folder>` keeps pictures of every state. */
test("pictures", async ({ page }) => {
  test.skip(!process.env.SHOTS, "pictures are taken on request");
  test.setTimeout(600_000);
  const states: [string, Partial<Fleet>, ((page: Page, server: Fleet) => Promise<unknown>)?][] = [
    ["usual", {}],
    ["note", {}, (one) => one.getByTestId("chat-composer").getByRole("group").getByRole("button").nth(1).click()],
    ["working", { state: "busy" }, (one) => box(one).fill("A few words\nand more of them")],
    ["approval", { state: "waiting", ask: permission }],
    ["question", { state: "waiting", ask: question }],
    ["plan", { state: "waiting", ask: { kind: "plan", id: "ask-4", text: "1. Change the parser.\n2. Add a test for an empty title.\n".repeat(4), questions: [] } }],
    ["offer", { chat: false, connected: false }, (one) => one.getByTestId("chat-composer").getByRole("group").getByRole("button").first().click()],
    ["consent", { chat: false, connected: false }, async (one) => {
      await one.getByTestId("chat-composer").getByRole("group").getByRole("button").first().click();
      await line(one).getByRole("button").click();
      await expect(one.getByTestId("conversation-connect")).toBeVisible();
    }],
    ["automation-off", { automation: false }],
    ["notes-off", { muted: true }, (one) => one.getByTestId("chat-composer").getByRole("group").getByRole("button").nth(1).click()],
    ["uncertain", { outcome: "uncertain" }, async (one) => {
      await box(one).fill("Did this arrive?");
      await box(one).press("Enter");
      await expect(line(one).getByRole("button")).toBeVisible();
    }],
    ["too-long", {}, async (one) => {
      await one.getByTestId("chat-composer").getByRole("group").getByRole("button").nth(1).click();
      await box(one).fill("words ".repeat(400));
    }],
    ["ended", { ended: true }],
    ["ended-left", {}, async (one, server) => {
      await box(one).fill("Using the coupon twice makes the total negative.\nPlease add that case to the cart tests.");
      server.ended = true;
      await feed(one);
      await expect(one.getByTestId("chat-composer-left")).toBeVisible();
    }],
  ];
  for (const [width, height] of [[420, 820], [390, 560], [320, 400]] as const) {
    await page.setViewportSize({ width, height });
    for (const [name, over, act] of states) {
      for (const [lang, dark] of [["ko", false], ["ko", true], ["en", false], ["en", true]] as const) {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        const server = fleet(over);
        await serve(page, server);
        await page.goto(`/?lang=${lang}${dark ? "&dark" : ""}`);
        await expect(page.getByTestId(over.ended ? "chat-composer-ended" : "chat-composer")).toBeVisible();
        if (over.chat !== false) await expect(page.getByTestId("view")).toContainText("Message 0");
        await act?.(page, server);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}-${lang}-${dark ? "dark" : "light"}.png`, animations: "disabled" });
      }
    }
  }
});
