import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { announce, API, CART, chooseLanguage, DOCS, ended, everyKind, HIDDEN, left, NIGHTLY, OVERLAP, PAT, PDMUX, read, report, serve, TWENTY_LINES, type End, type Server } from "./server";

/**
 * A session's notes and the page of every exchange, as the shell mounts them, over the routes' answers.
 * The same screens over a real server and real senders are `tests/ui/pdmux-session-notes.ui.spec.ts`.
 */
const thread = (page: Page): Locator => page.getByTestId("session-notes-thread");
const notes = (page: Page): Locator => page.getByTestId("session-note");
const cardOf = (page: Page, text: string): Locator => notes(page).filter({ hasText: text });

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function openPanel(page: Page, server: Server, query = ""): Promise<void> {
  await page.goto(`/?part=panel${query}`);
  await expect(page.getByTestId("session-notes-panel")).toBeVisible();
  if (!server.broken) await expect(thread(page)).toHaveAttribute("data-pdmux-notes-state", /shown|empty/);
}
async function openPage(page: Page, query = ""): Promise<void> {
  await page.goto(`/?part=page${query}`);
  await expect(page.getByTestId("notes-pairs-scroll")).not.toHaveAttribute("data-pdmux-notes-state", "reading");
}

/** Where a note's top is on screen. */
const topOf = async (note: Locator): Promise<number> => (await note.boundingBox())!.y;
const fromEnd = (page: Page): Promise<number> => thread(page).evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);

/** Nothing sticks out sideways, no text is cut unless it says so with an ellipsis, and no two notes overlap. */
async function faults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    for (const box of document.querySelectorAll<HTMLElement>("[data-testid='session-notes-thread'], [data-testid='notes-pairs-scroll']")) if (box.scrollWidth > box.clientWidth) out.push("a list scrolls sideways");
    const roots = document.querySelectorAll<HTMLElement>("[data-testid='part'], [data-testid='session-notes-panel']");
    for (const root of roots) {
      for (const element of root.querySelectorAll<HTMLElement>("*")) {
        if (element.closest(".sr-only") || element.children.length > 0 || !element.textContent?.trim()) continue;
        const box = element.getBoundingClientRect();
        if (box.width === 0) continue;
        const style = getComputedStyle(element);
        if (box.right > innerWidth + 0.5 || (element.scrollWidth > element.clientWidth + 1 && style.display !== "inline" && style.overflowX !== "visible" && style.textOverflow !== "ellipsis")) out.push(element.textContent.trim().slice(0, 40));
      }
    }
    const cards = [...document.querySelectorAll<HTMLElement>("[data-pdmux-note]")].map((card) => card.getBoundingClientRect());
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
    [...document.querySelectorAll<HTMLElement>("[data-testid='part'] :is(a, button, input), [data-testid='session-notes-panel'] :is(a, button, textarea)")].flatMap((control) => {
      const box = control.getBoundingClientRect();
      if (box.width === 0) return [];
      const around = getComputedStyle(control, "::after");
      const area = control.classList.contains("tap-area") ? { width: Number.parseFloat(around.width), height: Number.parseFloat(around.height) } : control.tagName === "INPUT" ? control.closest("label")!.getBoundingClientRect() : box;
      return area.width < 43.5 || area.height < 43.5 ? [`${control.getAttribute("aria-label") ?? control.textContent?.trim()} ${Math.round(area.width)}x${Math.round(area.height)}`] : [];
    }),
  );
}

test("[TC-PDCOORD-125] a session's panel is one thread of what it received and sent, in order, each with its way, the other end and the time", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await expect(notes(page)).toHaveCount(10);
  expect(await notes(page).evaluateAll((cards) => cards.map((card) => (card as HTMLElement).dataset.pdmuxNoteWay))).toEqual(["received", "sent", "received", "received", "received", "sent", "received", "received", "received", "sent"]);
  const sent = cardOf(page, "I am editing");
  await expect(sent).toContainText("Sent");
  await expect(sent.locator("[data-pdmux-note-name]")).toHaveText("web-cart");
  await expect(sent.locator("[data-pdmux-note-host]")).toHaveText("build-02");
  await expect(sent.locator("time")).toHaveText("01:20");
  await expect(page.locator("[data-pdmux-note-day]")).toHaveText(["Thursday, December 17", "Friday, December 18"]);
  // It opens at its end: the newest note is what a person came for.
  expect(await fromEnd(page)).toBeLessThan(2);
  await expect(page.getByTestId("session-notes-session")).toHaveText(/checkout-api\s*build-01/);
  expect(await faults(page)).toEqual([]);
  await shot(page, "panel-1440");
});

test("[TC-PDCOORD-127] each note says who read it and when, or why nobody will, and looking marks nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, [...everyKind(), left("02:01", API, DOCS, "Pushed out by newer ones.", { deliverable: false })]);
  await openPanel(page, server);
  const says = (text: string): Locator => cardOf(page, text).locator("[data-pdmux-note-read]");
  await expect(says("I only touch")).toHaveText("Read 01:31");
  await expect(says("I am editing")).toHaveText("Marked read by a person 01:25");
  await expect(says("The coupon total changes")).toHaveText("Read 01:09");
  await expect(says("total.ts is done")).toHaveText("Not read yet");
  await expect(says("Nothing to publish")).toHaveText("The session ended without reading it");
  await expect(says("The build of yesterday")).toHaveText("24 hours passed without it being read");
  await expect(says("Pushed out")).toHaveText("Newer notes took its place before it was read");
  expect(server.writes).toEqual([]);
  // The person's own press marks them, and the thread says it was a person.
  await page.getByTestId("session-notes-mark-read").click();
  await expect(says("One commit")).toHaveText("Marked read by a person 02:09");
  await expect(page.getByTestId("session-notes-mark-read")).toHaveCount(0);
  expect(server.writes.map((write) => [write.method, write.path])).toEqual([["POST", "/notes/ack"]]);
});

test("[TC-PDCOORD-130] a person, a run, pdmux's notice and a session that cannot be seen are told apart, and text stays text", async ({ page }) => {
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  const chip = (text: string): Locator => cardOf(page, text).locator("[data-pdmux-note-chip]");
  await expect(chip("One commit")).toHaveText("Person");
  await expect(chip("Issue 42")).toHaveText("Run");
  await expect(chip("claimed overlapping")).toHaveText("Overlap notice");
  await expect(cardOf(page, "claimed overlapping")).toHaveCSS("border-top-style", "dashed");
  await expect(chip("I only touch")).toHaveCount(0);
  await expect(cardOf(page, "The schema changed").locator("[data-pdmux-note-name]")).toHaveText("A session you cannot see");
  const text = cardOf(page, "I only touch").locator("[data-pdmux-note-text]");
  await expect(text).toHaveText("Fine. I only touch src/cart/view.ts. <b>First</b>: https://git.example.test/shop/pull/128");
  expect(await thread(page).locator("[data-pdmux-note-text] *").count()).toBe(0);
  expect(await cardOf(page, "The coupon total").locator("[data-pdmux-note-text]").innerText()).toBe(TWENTY_LINES);
});

test("[TC-PDCOORD-131] fifty at a time, older ones on request, and it says how long notes are kept", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const many = Array.from({ length: 70 }, (_, i) => left(`0${Math.floor(i / 60)}:${String(i % 60).padStart(2, "0")}`, i % 2 ? API : CART, i % 2 ? CART : API, `message ${i}`, read("02:00")));
  const server = await serve(page, many);
  await openPanel(page, server);
  await expect(notes(page)).toHaveCount(50);
  await expect(page.getByTestId("session-notes-kept")).toHaveCount(0);
  await thread(page).evaluate((box) => (box.scrollTop = 0));
  const first = cardOf(page, "message 20");
  const before = await topOf(first);
  await page.getByTestId("session-notes-older").click();
  await expect(notes(page)).toHaveCount(70);
  // Reading older notes leaves the one being read where it was.
  expect(Math.abs((await topOf(first)) - before)).toBeLessThan(2);
  await expect(page.getByTestId("session-notes-older")).toHaveCount(0);
  await expect(page.getByTestId("session-notes-kept")).toHaveText("Notes are kept for 30 days. A session receives only those from the last 24 hours.");
});

test("[TC-PDCOORD-131] empty says empty, unread says unread, and a failed read says neither", async ({ page }) => {
  const server = await serve(page, [], { broken: true });
  await openPanel(page, server);
  await expect(thread(page)).toHaveAttribute("data-pdmux-notes-state", "failed");
  await expect(thread(page)).toContainText("Could not read the notes.");
  await expect(thread(page)).not.toContainText("no notes");
  server.broken = false;
  await page.getByTestId("session-notes-retry").click();
  await expect(thread(page)).toHaveAttribute("data-pdmux-notes-state", "empty");
  await expect(thread(page)).toContainText("This session has sent and received no notes.");
  await expect(thread(page)).toContainText("Notes are kept for 30 days.");
  server.broken = true;
  await openPage(page);
  await expect(page.getByTestId("notes-pairs-scroll")).toHaveAttribute("data-pdmux-notes-state", "failed");
  server.broken = false;
  server.retentionDays = 0;
  await page.getByTestId("notes-pairs-retry").click();
  await expect(page.getByTestId("notes-pairs-scroll")).toContainText("There are no exchanged notes now.");
});

test("[TC-PDCOORD-132] a new note comes without opening again: at the end it shows, while reading above nothing moves", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(cardOf(page, "I start now")).toBeInViewport();
  expect(await fromEnd(page)).toBeLessThan(2);
  await expect(page.getByTestId("session-notes-fresh")).toHaveCount(0);

  await thread(page).evaluate((box) => (box.scrollTop = 150));
  const reading = cardOf(page, "Issue 42");
  const before = await topOf(reading);
  // One came under it, and one above it was read meanwhile: its line got a date and may be longer.
  server.notes = [...server.notes.map((note) => (note.text.startsWith("Nothing to publish") ? { ...note, ...read("02:03", "person") } : note)), left("02:03", CART, API, "One more thing."), left("02:04", CART, API, "And another.")];
  await announce(page);
  await expect(page.getByTestId("session-notes-fresh")).toHaveText("2 new notes");
  expect(Math.abs((await topOf(reading)) - before)).toBeLessThan(2);
  await page.getByTestId("session-notes-fresh").click();
  await expect(cardOf(page, "And another")).toBeInViewport();
  await expect(page.getByTestId("session-notes-fresh")).toHaveCount(0);
});

/** Moves the thread and keeps its scroll event from it, as a note faster than that event does. */
const scrollUntold = (page: Page, top: number): Promise<void> =>
  thread(page).evaluate((box, to) => {
    addEventListener("scroll", (e) => e.stopPropagation(), { capture: true, once: true });
    box.scrollTop = to;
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
  await expect(page.getByTestId("session-notes-fresh")).toHaveText("1 new note");
  expect(Math.abs((await topOf(reading)) - before)).toBeLessThan(2);
  await shot(page, "panel-late-scroll");
});

test("[TC-PDCOORD-236] a late scroll to the end follows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await thread(page).evaluate((box) => (box.scrollTop = 150));
  // Two frames: the thread has heard of this scroll.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await scrollUntold(page, 100_000);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(cardOf(page, "I start now")).toBeInViewport();
  await expect(page.getByTestId("session-notes-fresh")).toHaveCount(0);
});

test("[TC-PDCOORD-237] a shorter box still follows", async ({ page }) => {
  // Without an observer nothing moves a box that shrinks, so the note finds the end out of sight.
  await page.addInitScript(() => {
    window.ResizeObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} };
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await thread(page).evaluate((box) => Object.assign(box.style, { flex: "none", height: "200px" }));
  expect(await fromEnd(page)).toBeGreaterThan(40);
  server.notes = [...server.notes, left("02:02", CART, API, "Thanks. I start now.")];
  await announce(page);
  await expect(cardOf(page, "I start now")).toBeInViewport();
  expect(await fromEnd(page)).toBeLessThan(2);
});

test("[TC-PDCOORD-133] a session that ended keeps its name and its notes, and says it ended", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  for (const text of ["The build of yesterday", "Nothing to publish"]) {
    await expect(cardOf(page, text).locator("[data-pdmux-note-name]")).toHaveText("nightly-build");
    await expect(cardOf(page, text).locator("[data-pdmux-note-chip]")).toHaveText("Ended session");
  }
  await openPage(page);
  await page.getByTestId("notes-pair").filter({ hasText: "nightly-build" }).click();
  await expect(notes(page)).toHaveCount(2);
  await expect(page.getByTestId("notes-ends")).toContainText("Ended session");
  // A note can be left for the one that runs only.
  await expect(page.getByTestId("notes-write")).toHaveCount(1);
  await expect(page.getByTestId("notes-write")).toHaveAccessibleName("Leave a note for session checkout-api");
});

test("[TC-PDCOORD-144] a session that ends while its panel is open keeps its notes there, and the next one with its number gets nothing from it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  await expect(page.getByTestId("session-notes-mark-read")).toBeVisible();
  await page.getByTestId("session-notes-text").fill("half a thought");
  const gone = ended(API, "02:11");
  const was = (end: End): End => (end === API ? gone : end);
  server.notes = [...everyKind().map((note) => ({ ...note, from: was(note.from), to: was(note.to), deliverable: false })), left("02:12", CART, { ...API, name: "someone-else" } as End, "Welcome, new one.")];
  await report(page, ["$5"]);
  await announce(page);
  await report(page, ["$5", "$3"]);
  await announce(page);
  await expect(page.getByTestId("session-notes-ended")).toHaveText("Ended session");
  await expect(notes(page)).toHaveCount(10);
  await expect(cardOf(page, "Welcome, new one")).toHaveCount(0);
  await expect(page.getByTestId("session-notes-session")).toContainText("checkout-api");
  // The number is another session's: nothing here writes to it.
  await expect(page.getByTestId("session-notes-text")).toBeDisabled();
  await expect(page.getByTestId("session-notes-text")).toHaveValue("half a thought");
  await expect(page.getByTestId("session-notes-send")).toBeDisabled();
  await expect(page.locator("[data-pdmux-notes-state='ended']")).toHaveText("The session is not running. A note is left for a running session.");
  await expect(page.getByTestId("session-notes-accepting")).toHaveCount(0);
  await expect(page.getByTestId("session-notes-mark-read")).toHaveCount(0);
  expect(server.writes).toEqual([]);
  expect(await faults(page)).toEqual([]);
  await shot(page, "panel-ended-1440");
  for (const [width, height] of [[390, 844], [320, 568], [844, 390]] as const) {
    await page.setViewportSize({ width, height });
    expect(await faults(page)).toEqual([]);
    await shot(page, `panel-ended-${width}`);
  }
});

test("[TC-PDCOORD-145] a renamed sender's thread is whole, and two of one name each have a row and a thread of their own", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sam = (key: string, name = "Sam"): End => ({ kind: "person", key, name });
  const times = (i: number): string => `0${Math.floor(i / 60)}:${String(i % 60).padStart(2, "0")}`;
  // Sixty of one Sam, who changed names half way, and between them one of another Sam.
  const many = Array.from({ length: 60 }, (_, i) => left(times(i), sam("person-a", i < 30 ? "Sam" : "Samantha"), API, `from a ${i}`, read("02:00")));
  await serve(page, [...many, left(times(45), sam("person-b"), API, "from b", read("02:00")), left(times(70), sam("person-c", "Samantha"), API, "from c", read("02:00"))]);
  await openPage(page);
  const pair = page.getByTestId("notes-pair");
  await expect(pair).toHaveCount(3);
  await expect(notes(page)).toHaveCount(1);
  await pair.nth(1).click();
  await expect(cardOf(page, "from a 59")).toBeVisible();
  await page.getByTestId("session-notes-older").click();
  await expect(notes(page)).toHaveCount(60);
  await expect(cardOf(page, "from b")).toHaveCount(0);
  await expect(page.getByTestId("session-notes-older")).toHaveCount(0);
});

test("[TC-PDCOORD-126] every exchange is a pair, the last to write first, found by a session's name or by what a note says", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, [...everyKind(), left("00:10", CART, DOCS, "The cart needs a migration.", read("00:11")), left("00:20", DOCS, CART, "Written up.", read("00:21"))]);
  await openPage(page);
  const pair = page.getByTestId("notes-pair");
  await expect(pair).toHaveCount(8);
  await expect(pair.first()).toContainText("checkout-api");
  await expect(pair.first()).toContainText("web-cart");
  await expect(pair.first()).toContainText("Unread 1");
  // A wide window has room for the thread, so the first is open, its two voices told apart.
  await expect(pair.first()).toHaveAttribute("aria-current", "true");
  await expect(notes(page)).toHaveCount(3);
  await shot(page, "page-1440");

  await page.getByTestId("notes-find").fill("migration");
  await expect(pair).toHaveCount(1);
  await expect(pair.locator("[data-pdmux-pair-older]")).toHaveText("Found in an older note");
  await page.getByTestId("notes-find").fill("schema");
  await expect(pair.locator("mark")).toHaveText("schema");
  await page.getByTestId("notes-find").fill("nothing like it");
  await expect(page.getByTestId("notes-pairs-scroll")).toContainText("No name or note has “nothing like it” in it.");
  // The thread that was open stays while the list is narrowed.
  await expect(notes(page)).toHaveCount(3);
  await page.getByTestId("notes-find-clear").click();
  await expect(pair).toHaveCount(8);

  server.notes = [...server.notes, left("02:05", PAT, DOCS, "Please check the page.")];
  await announce(page);
  await expect(pair.first()).toContainText("Please check the page.");
  await expect(pair).toHaveCount(9);
  expect(server.writes).toEqual([]);
});

test("[TC-PDCOORD-126] on a phone a pair opens as a step of its own, and Back returns to the list where it was", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, everyKind());
  await openPage(page);
  await expect(page.getByTestId("notes-thread-column")).toBeHidden();
  const pair = page.getByTestId("notes-pair").filter({ hasText: /\bPat\b/ });
  await pair.click();
  await expect(page.getByTestId("notes-pairs-column")).toBeHidden();
  await expect(notes(page)).toHaveCount(1);
  await expect(page.getByTestId("notes-back")).toBeFocused();
  await page.getByTestId("notes-back").click();
  await expect(page.getByTestId("notes-pairs-column")).toBeVisible();
  await expect(pair).toBeFocused();
  await pair.click();
  await page.goBack();
  await expect(page.getByTestId("notes-pairs-column")).toBeVisible();
});

test("[TC-PDCOORD-126] a note is left from the panel of the session it is for, and the thread follows it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPage(page);
  await page.getByRole("button", { name: "Leave a note for session checkout-api" }).click();
  await expect(page.getByTestId("session-notes-session")).toContainText("checkout-api");
  await shot(page, "page-panel-1440");
  await page.getByTestId("session-notes-text").fill("Wait for the review.");
  await page.getByTestId("session-notes-send").click();
  await expect(page.getByTestId("session-notes-panel").getByTestId("session-note").last()).toContainText("Wait for the review.");
  await expect(page.getByTestId("session-notes-text")).toHaveValue("");
  expect(server.writes).toEqual([{ method: "POST", path: "/notes", body: { hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux", tmuxId: "$3", text: "Wait for the review." } }]);
  await page.getByTestId("session-notes-accepting").click();
  await expect(page.locator("[data-pdmux-notes-state='off']")).toBeVisible();
  await expect(page.getByTestId("session-notes-text")).toBeDisabled();
  await expect(page.getByTestId("session-notes-send")).toBeDisabled();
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
        expect((await thread(page).boundingBox())!.height).toBeGreaterThan(120);
        expect(await page.getByTestId("session-notes-text").evaluate((box) => getComputedStyle(box).fontSize)).toBe("16px");
        await shot(page, `panel-${width}-${lang}`);
        await cardOf(page, "The coupon total").scrollIntoViewIfNeeded();
        const long = cardOf(page, "The coupon total").locator("[data-pdmux-note-name]");
        expect(await long.evaluate((name) => name.getClientRects().length), "the long name wraps, whole").toBeGreaterThanOrEqual(width < 600 ? 2 : 1);
        await openPage(page, `&lang=${lang}`);
        expect(await faults(page)).toEqual([]);
        expect(await small(page)).toEqual([]);
        await shot(page, `page-${width}-${lang}`);
        await page.getByTestId("notes-pair").filter({ hasText: "fix-42" }).click();
        await expect(notes(page)).toHaveCount(1);
        expect(await faults(page)).toEqual([]);
        expect(await small(page)).toEqual([]);
        await shot(page, `page-thread-${width}-${lang}`);
      }
    });
  }

  test("[TC-PDCOORD-134] a phone on its side still shows notes between the switch and the draft", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    const server = await serve(page, everyKind());
    await openPanel(page, server);
    expect((await thread(page).boundingBox())!.height).toBeGreaterThan(80);
    expect(await small(page)).toEqual([]);
    await shot(page, "panel-844x390");
  });
});

test("[TC-PDCOORD-134] twenty lines in the draft grow it only so far, and the newest note stays in view", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await serve(page, everyKind());
  await openPanel(page, server);
  // 16px only where a phone would zoom into a smaller field.
  await expect(page.getByTestId("session-notes-text")).toHaveCSS("font-size", "14px");
  await page.getByTestId("session-notes-text").fill(TWENTY_LINES);
  expect((await page.getByTestId("session-notes-text").boundingBox())!.height).toBeLessThanOrEqual(160);
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);
  await expect(page.getByTestId("session-notes-send")).toBeInViewport({ ratio: 1 });
  await page.getByTestId("session-notes-text").fill(`${TWENTY_LINES}\none more`);
  await expect(page.getByTestId("session-notes-error")).toHaveText("A note is at most 20 lines.");
  await expect(page.getByTestId("session-notes-send")).toBeDisabled();
});

test("[TC-PDCOORD-130] the dark page reads as the light one does", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await serve(page, [...everyKind(), left("02:01", HIDDEN, NIGHTLY, "x", { deliverable: false }), left("02:02", PAT, DOCS, "y")]);
  await openPage(page, "&dark&lang=ko");
  await expect(notes(page)).toHaveCount(1);
  await page.getByTestId("notes-pair").filter({ hasText: "web-cart" }).first().click();
  await expect(notes(page)).toHaveCount(3);
  // Muted text on the tinted voice and on the chosen row still reaches 4.5:1.
  const ratios = await page.evaluate(() => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const over = (colours: string[]): number[] => {
      canvas.globalCompositeOperation = "source-over";
      canvas.clearRect(0, 0, 1, 1);
      for (const colour of colours) {
        canvas.fillStyle = colour;
        canvas.fillRect(0, 0, 1, 1);
      }
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const light = (rgb: number[]): number => rgb.map((value) => value / 255).map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)).reduce((sum, value, at) => sum + value * [0.2126, 0.7152, 0.0722][at]!, 0);
    return [...document.querySelectorAll<HTMLElement>("[data-pdmux-note] time, [data-pdmux-note-read], [aria-current] time, [aria-current] [data-pdmux-pair-preview], [data-pdmux-note-host]")].map((element) => {
      const behind: string[] = [];
      for (let at: HTMLElement | null = element; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
      const ground = light(over(behind));
      const ink = light(over([...behind, getComputedStyle(element).color]));
      return (Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05);
    });
  });
  expect(ratios.length).toBeGreaterThan(6);
  expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  await shot(page, "page-1440-dark-ko");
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
  const words = (page: Page): Locator => page.locator("[data-pdmux-note-kind='overlap'] [data-pdmux-note-text]");
  /** One notice from before the server kept both languages, and one from after. */
  const notices = () => [...everyKind(), left("00:40", PDMUX, API, OLD, { kind: "overlap", deliverable: false }), left("02:02", PDMUX, API, OVERLAP.text, { kind: "overlap", textKo: OVERLAP.textKo })];

  for (const [lang, text] of [["en", OVERLAP.text], ["ko", OVERLAP.textKo]] as const) {
    test(`[TC-PDCOORD-142] ${lang}: in the panel, in the list and in the thread; an old one as it was left, and a note as it was written`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const server = await serve(page, notices());
      await openPanel(page, server, `&lang=${lang}`);
      await expect(words(page)).toHaveText([OLD, text, text]);
      await expect(cardOf(page, "I only touch")).toHaveCount(1);
      await shot(page, `overlap-panel-1440-${lang}`);

      await openPage(page, `&lang=${lang}`);
      const pair = page.getByTestId("notes-pair").first();
      await expect(pair.locator("[data-pdmux-pair-preview]")).toHaveText(text);
      await expect(words(page)).toHaveText([OLD, text, text]);
      expect(await faults(page)).toEqual([]);
      await shot(page, `overlap-page-1440-${lang}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await openPage(page, `&lang=${lang}`);
      await expect(pair.locator("[data-pdmux-pair-preview]")).toHaveText(text);
      await shot(page, `overlap-list-390-${lang}`);
      await pair.click();
      await expect(words(page)).toHaveText([OLD, text, text]);
      expect(await faults(page)).toEqual([]);
      await shot(page, `overlap-thread-390-${lang}`);
    });
  }

  test("[TC-PDCOORD-142] a search finds the words on the screen and marks them in the row", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, notices());
    await openPage(page, "&lang=ko");
    const pair = page.getByTestId("notes-pair");
    const phrase = OVERLAP.textKo.slice(10, 30);
    expect(OVERLAP.text).not.toContain(phrase);
    await page.getByTestId("notes-find").fill(phrase);
    await expect(pair).toHaveCount(1);
    await expect(pair.locator("mark")).toHaveText(phrase);
    await expect(pair.locator("[data-pdmux-pair-older]")).toHaveCount(0);
    // The stored English finds it too, and the row does not claim an older note has it: there is none.
    await page.getByTestId("notes-find").fill("claimed overlapping");
    // Its words are not on the screen: the mark of the search before goes when this one is answered.
    await expect(pair.locator("mark")).toHaveCount(0);
    await expect(pair.locator("[data-pdmux-pair-preview]")).toHaveText(OVERLAP.textKo);
    await expect(pair.locator("[data-pdmux-pair-older]")).toHaveCount(0);
  });

  test("[TC-PDCOORD-142] choosing another language reads them again where the person is: the open thread, the search and the draft stay", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const server = await serve(page, notices());
    await openPage(page);
    await page.getByTestId("notes-find").fill("checkout-api on build-01");
    await expect(page.getByTestId("notes-pair")).toHaveCount(1);
    await expect(words(page)).toHaveText([OLD, OVERLAP.text, OVERLAP.text]);
    await chooseLanguage(page, "ko");
    await expect(words(page)).toHaveText([OLD, OVERLAP.textKo, OVERLAP.textKo]);
    await expect(page.locator("[data-pdmux-pair-preview]")).toHaveText(OVERLAP.textKo);
    await page.getByTestId("notes-find-clear").click();
    await expect(page.getByTestId("notes-pair").first().locator("[data-pdmux-pair-preview]")).toHaveText(OVERLAP.textKo);

    await openPanel(page, server, "&lang=ko");
    await page.getByTestId("session-notes-text").fill("half a thought");
    await chooseLanguage(page, "en");
    await expect(words(page)).toHaveText([OLD, OVERLAP.text, OVERLAP.text]);
    await expect(page.getByTestId("session-notes-text")).toHaveValue("half a thought");
    expect(server.writes).toEqual([]);
  });
});
