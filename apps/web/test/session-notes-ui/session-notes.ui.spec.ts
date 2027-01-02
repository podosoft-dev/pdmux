import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import { announce, API, CART, chooseLanguage, DOCS, ended, everyKind, hostSays, left, OVERLAP, PAT, PDMUX, read, report, serve, TWENTY_LINES, type End, type Server } from "./server";

/**
 * What a session's notes do in the chat, as the shell mounts its panel, over the routes' answers.
 * The same over a real server and real senders is `tests/ui/pdmux-session-notes.ui.spec.ts`.
 */
const thread = (page: Page): Locator => page.getByTestId("chat-thread");
const panel = (page: Page): Locator => page.getByTestId("chat-panel");
const notes = (page: Page): Locator => page.getByTestId("chat-note");
const cardOf = (page: Page, text: string): Locator => notes(page).filter({ hasText: text });
const box = (page: Page): Locator => page.getByTestId("chat-composer").getByRole("textbox");
const send = (page: Page): Locator => page.getByTestId("chat-composer").getByRole("button", { name: en.notes.send, exact: true });
const line = (page: Page): Locator => page.getByTestId("chat-composer-line");

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function openPanel(page: Page, server: Server, query = ""): Promise<void> {
  await page.goto(`/?part=panel${query}`);
  await expect(panel(page)).toBeVisible();
  if (!server.broken) await expect(thread(page)).toHaveAttribute("data-chat-state", /shown|empty/);
}

/** Where a note's top is on screen. */
const topOf = async (note: Locator): Promise<number> => (await note.boundingBox())!.y;
const fromEnd = (page: Page): Promise<number> => thread(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

/** Nothing sticks out sideways, no text is cut unless it says so with an ellipsis, and no two notes overlap. */
async function faults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    const root = document.querySelector<HTMLElement>("[data-testid='chat-panel']")!;
    const list = root.querySelector<HTMLElement>("[data-testid='chat-thread']")!;
    if (list.scrollWidth > list.clientWidth) out.push("the thread scrolls sideways");
    for (const element of root.querySelectorAll<HTMLElement>("*")) {
      if (element.closest(".sr-only") || element.children.length > 0 || !element.textContent?.trim()) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0) continue;
      const style = getComputedStyle(element);
      if (rect.right > innerWidth + 0.5 || (element.scrollWidth > element.clientWidth + 1 && style.display !== "inline" && style.overflowX !== "visible" && style.textOverflow !== "ellipsis")) out.push(element.textContent.trim().slice(0, 40));
    }
    const cards = [...root.querySelectorAll<HTMLElement>("[data-testid='chat-note']")].map((card) => card.getBoundingClientRect());
    cards.forEach((card, at) => {
      const before = cards[at - 1];
      if (before && before.bottom > card.top + 0.5) out.push(`note ${at} overlaps the one before it`);
    });
    return out;
  });
}

/** Every control a finger presses: 44px both ways, its own box or the area around it. */
async function small(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-testid='chat-panel'] :is(a, button, textarea)")].flatMap((control) => {
      const rect = control.getBoundingClientRect();
      // The sheet's handle is measured where the frame is (`chat-panel-ui`).
      if (rect.width === 0 || control.dataset.testid === "chat-handle") return [];
      const around = getComputedStyle(control, "::after");
      const grown = control.classList.contains("tap-area") || control.classList.contains("tap-target");
      const width = Math.max(rect.width, grown ? Number.parseFloat(around.width) || 0 : 0);
      const height = Math.max(rect.height, grown ? Number.parseFloat(around.height) || 0 : 0);
      return width < 43.5 || height < 43.5 ? [`${control.getAttribute("aria-label") ?? control.textContent?.trim()} ${Math.round(width)}x${Math.round(height)}`] : [];
    }),
  );
}

test("[TC-PDCOORD-125] a session's chat is one thread of what it received and sent, in order, each with its way, the other end and the time", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await expect(notes(page)).toHaveCount(10);
  expect(await notes(page).evaluateAll((cards) => cards.map((card) => (card as HTMLElement).dataset.side))).toEqual(["received", "sent", "received", "received", "received", "sent", "received", "received", "received", "sent"]);
  const sent = cardOf(page, "I am editing");
  await expect(sent).toContainText("web-cart");
  await expect(sent).toContainText("build-02");
  await expect(sent.locator("time")).toHaveText("01:20");
  await expect(page.getByTestId("chat-day")).toHaveCount(2);
  // It opens at its end: the newest note is what a person came for.
  expect(await fromEnd(page)).toBeLessThan(2);
  await expect(page.getByTestId("chat-head")).toContainText("checkout-api");
  await expect(page.getByTestId("chat-head")).toContainText("build-01");
  expect(await faults(page)).toEqual([]);
  await shot(page, "panel-1440");
});

test("[TC-PDCOORD-127] each note says who read it and when, or why nobody will, and looking marks nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, [...everyKind(), left("02:01", API, DOCS, "Pushed out by newer ones.", { deliverable: false })]);
  await openPanel(page, server);
  const says = (text: string): Locator => cardOf(page, text).getByTestId("chat-note-status");
  await expect(says("I only touch")).toContainText("Read 01:31");
  await expect(says("I am editing")).toContainText("Marked read by a person 01:25");
  await expect(says("The coupon total changes")).toContainText("Read 01:09");
  await expect(says("total.ts is done")).toContainText("Not read yet");
  await expect(says("Nothing to publish")).toContainText("The session ended without reading it");
  await expect(says("The build of yesterday")).toContainText("24 hours passed without it being read");
  await expect(says("Pushed out")).toContainText("Newer notes took its place before it was read");
  expect(server.writes).toEqual([]);
  // The person's own press marks them, and the thread says it was a person.
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-mark-read").click();
  await expect(says("One commit")).toContainText("Marked read by a person 02:09");
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-mark-read")).toHaveCount(0);
  expect(server.writes.map((write) => [write.method, write.path])).toEqual([["POST", "/notes/ack"]]);
});

test("[TC-PDCOORD-130] a person, a run, pdmux's notice and a session that cannot be seen are told apart, and text stays text", async ({ page }) => {
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  for (const [text, chip] of [["One commit", "Person"], ["Issue 42", "Run"], ["claimed overlapping", "Overlap notice"]] as const) {
    await expect(cardOf(page, text).getByText(chip, { exact: true })).toBeVisible();
  }
  await expect(cardOf(page, "claimed overlapping")).toHaveCSS("border-top-style", "dashed");
  await expect(cardOf(page, "The schema changed")).toContainText("A session you cannot see");
  const words = cardOf(page, "I only touch").getByTestId("chat-note-text");
  await expect(words).toHaveText("Fine. I only touch src/cart/view.ts. <b>First</b>: https://git.example.test/shop/pull/128");
  expect(await thread(page).locator("[data-testid='chat-note-text'] :not(span)").count()).toBe(0);
  expect(await cardOf(page, "The coupon total").getByTestId("chat-note-text").textContent()).toBe(TWENTY_LINES);
});

/** Moves the thread and keeps its scroll event from it, as a note faster than that event does. */
const scrollUntold = (page: Page, top: number): Promise<void> =>
  thread(page).evaluate((el, to) => {
    addEventListener("scroll", (e) => e.stopPropagation(), { capture: true, once: true });
    el.scrollTop = to;
  }, top);

test("[TC-PDCOORD-235] a late scroll keeps the place", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await scrollUntold(page, 150);
  const reading = cardOf(page, "Issue 42");
  const before = await topOf(reading);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(page.getByTestId("chat-fresh")).toHaveText(en.chat.freshOne);
  expect(Math.abs((await topOf(reading)) - before)).toBeLessThan(2);
  await shot(page, "panel-late-scroll");
});

test("[TC-PDCOORD-236] a late scroll to the end follows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await thread(page).evaluate((el) => (el.scrollTop = 150));
  // Two frames: the thread has heard of this scroll.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await scrollUntold(page, 100_000);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(cardOf(page, "I start now")).toBeInViewport();
  await expect(page.getByTestId("chat-fresh")).toHaveCount(0);
});

test("[TC-PDCOORD-237] a shorter box still follows", async ({ page }) => {
  // Without an observer nothing moves a box that shrinks, so the note finds the end out of sight.
  await page.addInitScript(() => {
    window.ResizeObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} };
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await thread(page).evaluate((el) => Object.assign(el.style, { flex: "none", height: "200px" }));
  expect(await fromEnd(page)).toBeGreaterThan(40);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(cardOf(page, "I start now")).toBeInViewport();
  expect(await fromEnd(page)).toBeLessThan(2);
});

test("[TC-PDCOORD-144] a session that ends while its chat is open keeps its notes there, and the next one with its number gets nothing from it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  const open = page.getByTestId("chat-target");
  await expect(open).toHaveAttribute("data-watching", /\/\$3$/);
  await box(page).fill("half a thought");
  const gone = ended(API, "02:11");
  const was = (end: End): End => (end === API ? gone : end);
  server.notes = [...everyKind().map((note) => ({ ...note, from: was(note.from), to: was(note.to), deliverable: false })), left("02:12", CART, { ...API, name: "someone-else" } as End, "Welcome, new one.")];
  await report(page, ["$5"]);
  await announce(page);
  await report(page, ["$5", "$3"]);
  await announce(page);
  await expect(page.getByTestId("chat-ended")).toBeVisible();
  await expect(notes(page)).toHaveCount(10);
  await expect(cardOf(page, "Welcome, new one")).toHaveCount(0);
  // The number is another session's: nothing here writes to it.
  await expect(page.getByTestId("chat-composer-ended")).toBeVisible();
  await expect(box(page)).toHaveCount(0);
  await expect(page.getByTestId("chat-pin")).toBeDisabled();
  expect(server.writes).toEqual([]);
  expect(await faults(page)).toEqual([]);
  await shot(page, "panel-ended-1440");
  // What comes to the next one is still told: nobody looks at its chat.
  await expect(open).not.toHaveAttribute("data-watching");
  // The button of its pane opens the next one's chat, and nothing of the one before is there.
  await page.evaluate(() => void dispatchEvent(new Event("pane-chat-button")));
  await expect(cardOf(page, "Welcome, new one")).toBeVisible();
  await expect(notes(page)).toHaveCount(1);
  await expect(page.getByTestId("chat-ended")).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
});

test("[TC-PDCOORD-144] a chat opened while its host was away ends too when the host is back with another session of its number", async ({ page }) => {
  const at = (createdAt: number, online: boolean) => ({ online, session: { createdAt } });
  const server = await serve(page, everyKind());
  await openPanel(page, server, `&host=${encodeURIComponent(JSON.stringify(at(100, true)))}`);
  await page.getByTestId("chat-close").click();
  await hostSays(page, at(100, false));
  await report(page, []);
  await page.evaluate(() => void dispatchEvent(new Event("pane-chat-button")));
  // What it has read by then is what it keeps: an id that is another session's is not asked again.
  await expect(notes(page)).toHaveCount(10);
  await box(page).fill("for the one before");
  // The thread hears of the number for the first time, so only the panel knows that it was another's.
  await hostSays(page, at(200, false));
  await report(page, ["$3"]);
  await hostSays(page, at(200, true));
  await expect(page.getByTestId("chat-composer-ended")).toBeVisible();
  await expect(box(page)).toHaveCount(0);
  await expect(notes(page)).toHaveCount(10);
});

test("[TC-PDCOORD-126] a note is left from the chat of the session it is for, and the thread follows it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await box(page).fill("Wait for the review.");
  await send(page).click();
  await expect(notes(page).last()).toContainText("Wait for the review.");
  await expect(box(page)).toHaveValue("");
  expect(server.writes).toEqual([{ method: "POST", path: "/notes", body: { hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux", tmuxId: "$3", text: "Wait for the review." } }]);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-accepting").click();
  await expect(line(page)).toContainText(en.notes.acceptingOff);
  await box(page).fill("Another.");
  await expect(send(page)).toBeDisabled();
});

test.describe("under a finger", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const [width, height] of [[390, 844], [320, 568], [768, 1024]] as const) {
    test(`[TC-PDCOORD-134] nothing is cut or too small to press at ${width}x${height}, with a long name and twenty lines`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const server = await serve(page, everyKind());
      for (const lang of ["en", "ko"]) {
        await openPanel(page, server, `&lang=${lang}&name=fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice`);
        expect(await faults(page)).toEqual([]);
        expect(await small(page)).toEqual([]);
        // The notes keep room between what is fixed above and below them.
        if (height > 568) expect((await thread(page).boundingBox())!.height).toBeGreaterThan(120);
        await expect(page.getByTestId("chat-composer").locator("textarea")).toHaveCSS("font-size", "16px");
        await shot(page, `panel-${width}-${lang}`);
      }
    });
  }

  // The sheet is 62% of a tall phone. On a short screen that is hardly more than its head and its draft.
  for (const [width, height, room] of [[320, 568, 120], [844, 390, 80]] as const) {
    test(`[TC-PDCOORD-317] the notes keep ${room}px at ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const server = await serve(page, everyKind());
      await openPanel(page, server, "&name=fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice");
      expect((await thread(page).boundingBox())!.height).toBeGreaterThan(room);
      await shot(page, `room-${width}x${height}`);
    });
  }

  // An iPhone on its side, with the address and tab bars of its browser.
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDCOORD-428] the draft is one row at 750x290, and the notes keep 80px (${lang})`, async ({ page }) => {
      await page.setViewportSize({ width: 750, height: 290 });
      const server = await serve(page, everyKind());
      await openPanel(page, server, `&lang=${lang}&name=fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice`);
      expect((await thread(page).boundingBox())!.height).toBeGreaterThan(80);
      // By its place: its name is in the language of the page.
      const sends = page.getByTestId("chat-composer").getByRole("button").last();
      const draft = (await box(page).boundingBox())!;
      const button = (await sends.boundingBox())!;
      expect(Math.abs(draft.y + draft.height - button.y - button.height), "one row").toBeLessThanOrEqual(2);
      expect(draft.width, "most of the row is the draft").toBeGreaterThan(280);
      await expect(sends).toBeInViewport({ ratio: 1 });
      expect(await small(page)).toEqual([]);
      // What the line says is still read out, and what stops the draft is still on screen.
      await expect(line(page).getByRole("status")).not.toBeEmpty();
      await box(page).fill(`${TWENTY_LINES}\none more`);
      expect((await line(page).getByRole("status").boundingBox())!.width).toBeGreaterThan(100);
      await shot(page, `side-750x290-${lang}`);
    });
  }

  for (const early of [false, true]) {
    test(`[TC-PDCOORD-429] turning the phone keeps the newest note in view${early ? ", also where the browser moves the thread first" : ""}`, async ({ page }) => {
      // Safari on iOS does: its scroll event comes before the new size is observed.
      if (early) {
        await page.addInitScript(() =>
          addEventListener("resize", () => {
            const box = document.querySelector("[data-pdmux-item]")?.closest(".overflow-y-auto");
            if (box) box.scrollTop -= 124;
          }),
        );
      }
      await page.setViewportSize({ width: 390, height: 664 });
      const server = await serve(page, everyKind());
      await openPanel(page, server);
      await expect.poll(() => fromEnd(page)).toBeLessThan(2);
      for (const [width, height] of [[750, 290], [390, 664], [750, 290]] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(300);
        expect(await fromEnd(page), `${width}x${height}`).toBeLessThan(2);
      }
      // Somebody who reads further up is not taken to the end.
      await thread(page).evaluate((box) => (box.scrollTop = 200));
      await page.waitForTimeout(100);
      await page.setViewportSize({ width: 390, height: 664 });
      await page.waitForTimeout(300);
      expect(await fromEnd(page)).toBeGreaterThan(40);
    });
  }

  test("[TC-PDCOORD-134] a phone on its side still shows notes between the head and the draft", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    const server = await serve(page, everyKind());
    await openPanel(page, server);
    await expect(thread(page)).toBeVisible();
    expect(await small(page)).toEqual([]);
    await shot(page, "panel-844x390");
  });
});

test("[TC-PDCOORD-134] twenty lines in the draft grow it only so far, and the newest note stays in view", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  // 16px only where a phone would zoom into a smaller field.
  await expect(box(page)).toHaveCSS("font-size", "14px");
  await box(page).fill(TWENTY_LINES);
  expect((await box(page).boundingBox())!.height).toBeLessThanOrEqual(160);
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);
  await expect(send(page)).toBeInViewport({ ratio: 1 });
  await box(page).fill(`${TWENTY_LINES}\none more`);
  await expect(line(page)).toContainText("A note is at most 20 lines.");
  await expect(send(page)).toBeDisabled();
});

test("[TC-PDCOORD-135] the retention field says what 0 and fewer days do before they are saved", async ({ page }) => {
  await serve(page, []);
  await page.goto("/?part=kept");
  const days = page.getByLabel("days");
  await expect(page.getByTestId("fleet-notes-kept")).toHaveCount(0);
  await days.fill("7");
  await expect(page.getByTestId("fleet-notes-kept")).toHaveText("Saving deletes notes older than 7 days.");
  await days.fill("0");
  await expect(page.getByTestId("fleet-notes-kept")).toContainText("With 0 a note stays for 24 hours at most");
  await days.fill("90");
  await expect(page.getByTestId("fleet-notes-kept")).toHaveCount(0);
});

test.describe("[TC-PDCOORD-142] pdmux's overlap notice is in the screen's language", () => {
  const OLD = "Two sessions claimed overlapping paths in acme/docs: docs on build-02 and checkout-api on build-01.";
  const words = (page: Page): Locator => page.locator("[data-testid='chat-note'].border-dashed [data-testid='chat-note-text']");
  /** One notice from before the server kept both languages, and one from after. */
  const notices = () => [...everyKind(), left("00:40", PDMUX, API, OLD, { kind: "overlap", deliverable: false }), left("02:02", PDMUX, API, OVERLAP.text, { kind: "overlap", textKo: OVERLAP.textKo })];

  for (const [lang, text] of [["en", OVERLAP.text], ["ko", OVERLAP.textKo]] as const) {
    test(`[TC-PDCOORD-142] ${lang}: in the chat; an old one as it was left, and a note as it was written`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const server = await serve(page, notices());
      await openPanel(page, server, `&lang=${lang}`);
      await expect(words(page)).toHaveText([OLD, text, text]);
      await expect(cardOf(page, "I only touch")).toHaveCount(1);
      await shot(page, `overlap-panel-1440-${lang}`);
      await page.setViewportSize({ width: 390, height: 844 });
      await openPanel(page, server, `&lang=${lang}`);
      await expect(words(page)).toHaveText([OLD, text, text]);
      expect(await faults(page)).toEqual([]);
      await shot(page, `overlap-panel-390-${lang}`);
    });
  }

  test("[TC-PDCOORD-142] choosing another language reads them again where the person is: the draft stays", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const server = await serve(page, notices());
    await openPanel(page, server, "&lang=ko");
    await expect(words(page)).toHaveText([OLD, OVERLAP.textKo, OVERLAP.textKo]);
    await box(page).fill("half a thought");
    await chooseLanguage(page, "en");
    await expect(words(page)).toHaveText([OLD, OVERLAP.text, OVERLAP.text]);
    await expect(box(page)).toHaveValue("half a thought");
    expect(server.writes).toEqual([]);
  });
});

test("[TC-PDCOORD-133] a session that ended keeps its name and its notes, and says it ended", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  for (const text of ["The build of yesterday", "Nothing to publish"]) {
    await expect(cardOf(page, text)).toContainText("nightly-build");
    await expect(cardOf(page, text).getByText(en.notes.endedSession, { exact: true })).toBeVisible();
  }
});
