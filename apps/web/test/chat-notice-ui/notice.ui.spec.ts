import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { HOST, Server } from "../chat-ui/fixtures";
import { contrast } from "../contrast";

/**
 * How a person notices a message: the chat button and number on every pane head, the preview over the
 * pane and the notice for a session no pane shows. The harness runs the app's components over a real
 * grid with the inbox's answers given by the test.
 */
const SIZES = { wide: { width: 1440, height: 900 }, tablet: { width: 1024, height: 768 }, phone: { width: 390, height: 844 }, small: { width: 320, height: 568 } } as const;
const ASK = { id: "q1", kind: "permission", text: "Bash: git push origin fix/42" };
const LONG_SENDER = "fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice";
const LONG_TEXT = "The deploy script is changing __main__.py until 16:00, so tell me first if you want to change anything above line 13. 🚀";

type Said = { at: number; notes?: number; answers?: number; waiting?: typeof ASK | null; text?: string; from?: string; kind?: "note" | "answer" };

async function open(page: Page, query = "", size: { width: number; height: number } = SIZES.wide): Promise<void> {
  await page.setViewportSize(size);
  await page.goto(`/?${query}`);
  await expect(page.locator("[data-pdmux-pane='p1']")).toBeVisible();
  await page.waitForFunction(() => "__say" in window);
}
const say = (page: Page, rows: Said[]): Promise<string> => page.evaluate((all) => (window as never as { __say: (rows: unknown) => Promise<string> }).__say(all), rows);
const panel = (page: Page): Promise<{ open: boolean; key: string | null }> => page.evaluate(() => (window as never as { __panel: () => { open: boolean; key: string | null } }).__panel());
const pane = (page: Page, id: string): Locator => page.locator(`[data-pdmux-pane='${id}']`);
const button = (page: Page, id: string): Locator => pane(page, id).locator("[data-pdmux-chat]");
const preview = (page: Page, id: string): Locator => pane(page, id).getByTestId("pane-preview");

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

/** The box of the terminal and its xterm rows, which a preview must not change. */
const terminalBox = (page: Page, id: string) =>
  pane(page, id).evaluate((element) => {
    const surface = element.querySelector<HTMLElement>(".pdmux-pane-surface")!;
    const viewport = element.querySelector<HTMLElement>(".xterm-viewport");
    const box = surface.getBoundingClientRect();
    return { width: box.width, height: box.height, top: box.top, scroll: viewport?.scrollTop ?? 0, rows: element.querySelectorAll(".xterm-rows > div").length };
  });

test("[TC-PDCOORD-270] every pane with a session id has the button, with no number until there is one", async ({ page }) => {
  await open(page);
  for (const id of ["p1", "p2", "p3"]) await expect(button(page, id)).toBeVisible();
  await expect(button(page, "p4")).toHaveCount(0);
  await expect(button(page, "p1")).toHaveAccessibleName("Chat");
  await expect(button(page, "p1").locator("[data-pdmux-chat-count]")).toHaveCount(0);
  await say(page, [{ at: 1, notes: 1 }, { at: 2, notes: 4, answers: 8 }, { at: 3, notes: 120 }]);
  await expect(button(page, "p1").locator("[data-pdmux-chat-count]")).toHaveText("1");
  await expect(button(page, "p2").locator("[data-pdmux-chat-count]")).toHaveText("12");
  await expect(button(page, "p3").locator("[data-pdmux-chat-count]")).toHaveText("99+");
  await expect(button(page, "p1")).toHaveAccessibleName("Chat, 1 new message");
  await expect(button(page, "p2")).toHaveAccessibleName("Chat, 12 new messages");
  await shot(page, "1440-light-counts");
});

for (const theme of ["light", "dark"] as const) {
  test(`[TC-PDCOORD-271] only an AI that waits is drawn in the attention colour, and both numbers read (${theme})`, async ({ page }) => {
    await open(page, theme === "dark" ? "dark" : "");
    await say(page, [{ at: 1, notes: 2 }, { at: 2, waiting: ASK }]);
    await expect(button(page, "p1").locator("[data-pdmux-chat-count='unseen']")).toHaveText("2");
    await expect(button(page, "p2").locator("[data-attention-count]")).toHaveText("1");
    await expect(button(page, "p1").locator("[data-attention-count]")).toHaveCount(0);
    await expect(button(page, "p2")).toHaveAccessibleName("Chat, the AI waits for an answer");
    for (const [id, name] of [["p1", "unseen on the focused head"], ["p3", "unseen"], ["p2", "waiting"]] as const) {
      if (id === "p3") await say(page, [{ at: 1, notes: 2 }, { at: 2, waiting: ASK }, { at: 3, notes: 2 }]);
      const ratio = await contrast(button(page, id).locator("[data-pdmux-chat-count], [data-attention-count]"));
      expect(ratio, `${name}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    }
    await shot(page, `1440-${theme}-ask`);
  });
}

test("[TC-PDCOORD-272] the button opens the chat on its pane's session, shows it, and closes it again", async ({ page }) => {
  await open(page);
  await button(page, "p2").click();
  expect(await panel(page)).toEqual({ open: true, key: "$2" });
  await expect(button(page, "p2")).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, "p1")).toHaveAttribute("aria-pressed", "false");
  await button(page, "p2").click();
  expect((await panel(page)).open).toBe(false);
});

test("[TC-PDCOORD-274] a message shows over the pane without changing the terminal, and a press opens the chat", async ({ page }) => {
  await open(page);
  const before = await terminalBox(page, "p3");
  await say(page, [{ at: 3, notes: 1, from: LONG_SENDER, text: LONG_TEXT }]);
  const card = preview(page, "p3");
  await expect(card).toBeVisible();
  await expect(card.locator("xpath=..")).toHaveAttribute("role", "status");
  await expect(card.locator("[data-pdmux-preview-about]")).toHaveText("Note from build-02");
  expect(await terminalBox(page, "p3")).toEqual(before);
  // Outside the card the pointer is the terminal's: what is at a point below it is not the card.
  const box = (await card.boundingBox())!;
  const below = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[data-testid='pane-preview'], .pdmux-pane-notice") === null, [box.x + 20, box.y + box.height + 30]);
  expect(below).toBe(true);
  const faults = await card.evaluate((element) => {
    const text = element.querySelector<HTMLElement>("[data-pdmux-preview-text]")!;
    const close = element.querySelector<HTMLElement>("[data-testid='pane-preview-close']")!.getBoundingClientRect();
    const whole = element.getBoundingClientRect();
    return { oneLine: text.getClientRects().length === 1 && text.offsetHeight < 30, inside: close.right <= whole.right && close.left >= whole.left };
  });
  expect(faults).toEqual({ oneLine: true, inside: true });
  await shot(page, "1440-light-preview-long");
  await card.getByTestId("pane-preview-open").click();
  expect(await panel(page)).toEqual({ open: true, key: "$3" });
  await expect(card).toHaveCount(0);
});

test("[TC-PDCOORD-319] a note's card opens a box for a note; an answer's, a question's and one with words in it stay as they are", async ({ page }) => {
  await open(page);
  const box = (key: string) => page.evaluate((one) => (window as never as { __box(key: string): string | null }).__box(one), key);
  const press = async (at: number, said: Omit<Said, "at">) => {
    await say(page, [{ at, ...said }]);
    await preview(page, `p${at}`).getByTestId("pane-preview-open").click();
    expect(await panel(page)).toEqual({ open: true, key: `$${at}` });
    return box(`$${at}`);
  };
  expect(await press(1, { answers: 1, kind: "answer", text: "Fixed." })).toBeNull();
  expect(await press(2, { notes: 1, waiting: { id: "q1", kind: "question", text: "Which branch?" } })).toBeNull();
  expect(await press(3, { notes: 1, text: "Can you check line 13?" })).toBe("note");
  await page.evaluate(() => (window as never as { __write(key: string, text: string): void }).__write("$2", "for the AI"));
  expect(await press(2, { notes: 2, text: "One more." })).toBe("ai");
});

test("[TC-PDCOORD-274] it leaves after six seconds, waits while the pointer is over it, and an ask stays", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await say(page, [{ at: 1, notes: 1 }]);
  await expect(preview(page, "p1")).toBeVisible();
  await preview(page, "p1").hover();
  await page.clock.runFor(20_000);
  await expect(preview(page, "p1")).toBeVisible();
  await page.mouse.move(5, 800);
  await page.clock.runFor(6_100);
  await expect(preview(page, "p1")).toHaveCount(0);
  await say(page, [{ at: 1, notes: 1 }, { at: 2, waiting: ASK }]);
  await page.clock.runFor(60_000);
  await expect(preview(page, "p2")).toContainText("git push origin fix/42");
  await say(page, [{ at: 1, notes: 1 }]);
  await expect(preview(page, "p2")).toHaveCount(0);
});

test("[TC-PDCOORD-274] a pane under 200px wide shows no card", async ({ page }) => {
  await open(page, "nine", { width: 620, height: 600 });
  await say(page, [{ at: 1, notes: 1 }]);
  await page.waitForTimeout(300);
  await expect(page.getByTestId("pane-preview")).toHaveCount(0);
});

test("[TC-PDCOORD-274] a pane too small for the card tells its message as a notice", async ({ page }) => {
  await open(page, "width=300");
  await say(page, [{ at: 3, notes: 1, from: "deploy", text: "from a small pane" }]);
  await expect(preview(page, "p3")).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]")).toContainText("from a small pane");
});

test("[TC-PDCOORD-274] the live region of a pane is there before a card is", async ({ page }) => {
  await open(page);
  await expect(preview(page, "p3")).toHaveCount(0);
  await expect(pane(page, "p3").locator(".pdmux-pane-notice [role='status'][aria-live='polite']")).toHaveCount(1);
});

test("[TC-PDCOORD-277] messages that follow each other are one card that says how many", async ({ page }) => {
  await open(page);
  await say(page, [{ at: 1, notes: 1, text: "one" }]);
  await say(page, [{ at: 1, notes: 2, text: "two" }]);
  await expect(preview(page, "p1")).toHaveCount(1);
  await expect(preview(page, "p1").locator("[data-pdmux-preview-text]")).toHaveText("two");
  await expect(preview(page, "p1").locator("[data-pdmux-preview-count]")).toHaveText("2 messages");
});

test("[TC-PDCOORD-276] a session no pane shows is a notice once, and its Open opens the chat where it is", async ({ page }) => {
  await open(page);
  await say(page, [{ at: 8, notes: 1, from: "deploy", text: "the build is green" }]);
  const notice = page.locator("[data-sonner-toast]");
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("the build is green");
  await expect(page.getByTestId("pane-preview")).toHaveCount(0);
  await say(page, [{ at: 8, notes: 2, from: "deploy", text: "and deployed" }]);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("and deployed");
  const url = page.url();
  await notice.getByRole("button", { name: "Open" }).click();
  expect(await panel(page)).toEqual({ open: true, key: "$8" });
  expect(page.url()).toBe(url);
});

test.describe("a message that came to the open chat", () => {
  /** The real panel beside the panes, with the chat of `$at` open and its end on screen. */
  async function reading(page: Page, at = 1): Promise<Server> {
    const server = new Server();
    Object.assign(server, { notes: server.notes.slice(-3), chats: [], unread: 0 });
    await server.serve(page);
    await open(page, "chat");
    await page.evaluate((one) => (window as never as { __show(at: number): void }).__show(one), at);
    await expect(page.getByTestId("chat-note")).toHaveCount(3);
    await expect.poll(() => page.evaluate(() => (window as never as { __watching(): string | null }).__watching())).toBe(`${HOST}/tmux/$${at}`);
    return server;
  }
  const notices = (page: Page): Locator => page.locator("[data-sonner-toast]");
  /** The cards and notices there are now: both go by themselves, so waiting for none would find none. */
  const told = async (page: Page): Promise<number> => (await notices(page).count()) + (await page.getByTestId("pane-preview").count());

  test("[TC-PDCOORD-326] is told over its pane when the panel was closed before it was drawn", async ({ page }) => {
    await reading(page);
    await say(page, [{ at: 1, notes: 1, text: "not drawn yet" }]);
    await page.waitForTimeout(1_000);
    expect(await told(page)).toBe(0);
    await page.getByTestId("chat-close").click();
    await expect(preview(page, "p1")).toContainText("not drawn yet");
    await expect(notices(page)).toHaveCount(0);
    await shot(page, "1440-light-left-before-drawn");
  });

  test("[TC-PDCOORD-326] is told over its pane when another chat was opened before it was drawn", async ({ page }) => {
    await reading(page);
    await say(page, [{ at: 1, notes: 1, text: "not drawn yet" }]);
    await button(page, "p3").click();
    await expect(preview(page, "p1")).toContainText("not drawn yet");
    await expect(preview(page, "p3")).toHaveCount(0);
    await expect(notices(page)).toHaveCount(0);
  });

  test("[TC-PDCOORD-326] is not told because its session ended: the chat is still open to draw it, and is told of when it is closed first", async ({ page }) => {
    await reading(page, 8);
    await say(page, [{ at: 8, notes: 1, text: "the last words" }]);
    await page.evaluate(() => (window as never as { __end(at: number): void }).__end(8));
    await expect(page.getByTestId("chat-ended")).toBeVisible();
    await page.waitForTimeout(1_500);
    expect(await told(page)).toBe(0);
    await page.getByTestId("chat-close").click();
    await expect(notices(page)).toHaveCount(1);
    await expect(notices(page)).toContainText("the last words");
  });

  test("[TC-PDCOORD-326] is not told once it was on screen", async ({ page }) => {
    const server = await reading(page);
    const createdAt = await say(page, [{ at: 1, notes: 1, text: "drawn in time" }]);
    server.arrive({ createdAt, text: "drawn in time" });
    await page.evaluate(() => (window as never as { __notesChanged(): void }).__notesChanged());
    await expect(page.getByTestId("chat-panel")).toContainText("drawn in time");
    await expect(button(page, "p1").locator("[data-pdmux-chat-count]")).toHaveCount(0);
    await page.getByTestId("chat-close").click();
    await page.waitForTimeout(2_000);
    expect(await told(page)).toBe(0);
  });
});

test("[TC-PDCOORD-279] what was unseen when the page opened is counted and not announced", async ({ page }) => {
  await open(page, "seeded");
  await page.waitForTimeout(300);
  await expect(page.getByTestId("pane-preview")).toHaveCount(0);
});

/** The head of each pane: one line, the name's floor, "+N" kept and nothing of the chat button cut. */
async function headFaults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const head of document.querySelectorAll<HTMLElement>(".pdmux-pane-head, .pdmux-pane header")) {
      const owner = head.closest("[data-pdmux-pane]")!.getAttribute("data-pdmux-pane");
      const box = head.getBoundingClientRect();
      if (box.height > 52) out.push(`${owner}: head ${box.height}px is not one line`);
      const chat = head.querySelector<HTMLElement>("[data-pdmux-chat]");
      if (chat) {
        const c = chat.getBoundingClientRect();
        if (c.right > box.right + 0.5 || c.left < box.left - 0.5 || chat.scrollWidth > chat.clientWidth + 1) out.push(`${owner}: chat button cut ${Math.round(c.left)}-${Math.round(c.right)} of ${Math.round(box.left)}-${Math.round(box.right)}, ${chat.clientWidth} for ${chat.scrollWidth}; ${[...head.children].map((e) => `${e.className.toString().slice(0, 24)} ${Math.round(e.getBoundingClientRect().width)}`).join(", ")}`);
      }
      const name = head.querySelector<HTMLElement>(".pdmux-pane-name");
      if (name && name.getBoundingClientRect().width < Math.min(64, name.scrollWidth) - 0.5) out.push(`${owner}: name ${name.getBoundingClientRect().width}px`);
      if (head.querySelector("[data-pdmux-tags-row]") && !head.querySelector("[data-pdmux-tags-more], [data-pdmux-tags-row] .pdmux-pane-tag")) out.push(`${owner}: tags gone, head ${Math.round(box.width)}: ${[...head.children].map((e) => `${e.className.toString().slice(0, 18)} ${Math.round(e.getBoundingClientRect().width)}`).join(", ")}; name ${Math.round(name?.getBoundingClientRect().width ?? 0)}`);
    }
    return out;
  });
}

// Beside the session list and the open chat panel a pane of four is about 250px on a 1200px touch screen.
for (const [kind, extra] of [["the desktop grid", ""], ["a grid with the focus mark", "&flat"]] as const) {
  test(`[TC-PDCOORD-273] beside an open panel on touch nothing of a head lies on a button: ${kind}`, async ({ browser }) => {
    const size = { width: 1200, height: 800 };
    const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true, baseURL: "http://127.0.0.1:5253" });
    const page = await context.newPage();
    await open(page, `width=500&long&run&tags${extra}`, size);
    await say(page, [{ at: 1, notes: 120 }, { at: 2, waiting: ASK }]);
    await expect(button(page, "p2").locator("[data-attention-count]")).toBeVisible();
    for (const id of ["p1", "p2"]) {
      await pane(page, id).locator(".pdmux-pane-heading").click({ position: { x: 4, y: 4 } });
      await page.waitForTimeout(400);
      // At about 235px the name at its floor and "+N" do not both fit beside three 44px buttons: the count goes then.
      expect((await headFaults(page)).filter((fault) => !fault.includes("tags gone")), id).toEqual([]);
      const overlaps = await pane(page, id).evaluate((element) => {
        const buttons = [...element.querySelectorAll<HTMLElement>(".pdmux-pane-head button")].filter((one) => !one.closest(".pdmux-pane-heading") && one.getClientRects().length > 0);
        const first = Math.min(...buttons.map((one) => one.getBoundingClientRect().left));
        const drawn = [...element.querySelectorAll<HTMLElement>(".pdmux-pane-heading > :not([data-pdmux-measure])")].filter((one) => one.getBoundingClientRect().width > 1);
        const past = drawn.filter((one) => one.getBoundingClientRect().right > first + 0.5).map((one) => `${one.className} ends ${one.getBoundingClientRect().right - first}px past`);
        const each = buttons.map((one) => one.getBoundingClientRect()).sort((a, b) => a.left - b.left);
        return [...past, ...each.slice(1).filter((box, at) => box.left < each[at]!.right - 0.5).map(() => "buttons overlap")];
      });
      expect(overlaps, id).toEqual([]);
      await expect(button(page, id)).toBeVisible();
      // A pane always names its session.
      expect((await pane(page, id).locator(".pdmux-pane-name").boundingBox())?.width ?? 0, id).toBeGreaterThanOrEqual(40);
    }
    // The card on a narrow pane keeps its sender, and nothing of its header lies under the close button.
    const header = await preview(page, "p1").evaluate((card) => {
      const close = card.querySelector<HTMLElement>("[data-testid='pane-preview-close']")!.getBoundingClientRect();
      const from = card.querySelector<HTMLElement>("[data-pdmux-preview-from]")!;
      const parts = [...card.querySelectorAll<HTMLElement>("[data-pdmux-preview-from], [data-pdmux-preview-about], [data-pdmux-preview-count]")];
      return { from: from.getBoundingClientRect().width, under: parts.filter((part) => part.getBoundingClientRect().right > close.left + 0.5).length };
    });
    expect(header.from).toBeGreaterThanOrEqual(30);
    expect(header.under).toBe(0);
    await shot(page, `1200-touch-beside-panel${extra.replace("&", "-")}`);
    await context.close();
  });
}

for (const [label, query, size, touch] of [
  ["four panes on 1024px touch with a run and three tags", "run&tags&long", SIZES.tablet, true],
  ["nine panes on 1440px with a run and three tags", "nine&run&tags", SIZES.wide, false],
  ["four panes while reconnecting", "reconnecting&run&tags", SIZES.tablet, true],
] as const) {
  test(`[TC-PDCOORD-273] the head stays one line and keeps the name and "+N": ${label}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch, baseURL: "http://127.0.0.1:5253" });
    const page = await context.newPage();
    await open(page, query, size);
    await say(page, [{ at: 1, notes: 120 }, { at: 2, waiting: ASK }]);
    await expect(button(page, "p1").locator("[data-pdmux-chat-count]")).toHaveText("99+");
    await page.waitForTimeout(400);
    expect(await headFaults(page)).toEqual([]);
    const more = pane(page, "p1").locator("[data-pdmux-tags-more]");
    await expect(more).toBeVisible();
    // The output button gives way to the menu where the line is short; the chat button never does.
    const output = await pane(page, "p1").locator("[data-pdmux-history]").count();
    if (output === 0) {
      await pane(page, "p1").locator("[data-pdmux-pane-more]").click();
      await expect(page.getByTestId("pane-actions-menu").locator("[data-pdmux-history]")).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await shot(page, `${size.width}-touch-${query.replaceAll("&", "-")}`);
    await context.close();
  });
}

test("[TC-PDCOORD-268] a phone's header button opens and closes the chat without leaving the screen", async ({ browser }) => {
  for (const size of [SIZES.phone, SIZES.small]) {
    const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true, baseURL: "http://127.0.0.1:5253" });
    const page = await context.newPage();
    await open(page, "", size);
    const chat = page.locator("#pdmux-phone-pane-actions [data-pdmux-chat]");
    await expect(chat).toBeVisible();
    const box = (await chat.boundingBox())!;
    expect([box.width, box.height]).toEqual([44, 44]);
    await say(page, [{ at: 1, notes: 12 }]);
    await expect(chat.locator("[data-pdmux-chat-count]")).toHaveText("12");
    await expect(preview(page, "p1")).toBeVisible();
    await shot(page, `${size.width}-phone`);
    const url = page.url();
    await chat.tap();
    expect(await panel(page)).toEqual({ open: true, key: "$1" });
    await chat.tap();
    expect((await panel(page)).open).toBe(false);
    expect(page.url()).toBe(url);
    await context.close();
  }
});

test("[TC-PDCOORD-274] Korean and dark: the words and the card", async ({ page }) => {
  await open(page, "lang=ko&dark");
  await say(page, [{ at: 3, notes: 1, from: LONG_SENDER, text: "The deploy is done. You may change __main__.py now." }]);
  await expect(preview(page, "p3").locator("[data-pdmux-preview-about]")).toHaveText(ko.chatNotice.noteFrom.replace("{host}", "build-02"));
  await expect(button(page, "p3")).toHaveAccessibleName(`${ko.chatNotice.chat}, ${ko.chatNotice.oneNew}`);
  await shot(page, "1440-dark-ko-preview");
});
