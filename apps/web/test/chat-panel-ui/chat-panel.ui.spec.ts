import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

/** The frame of the chat panel: where it lies at each width, what it covers, and what it leaves alone. */

const HOST = "11111111-1111-4111-8111-111111111111";

async function open(page: Page, width: number, height: number, query = ""): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(`/?${query}`);
  await expect(page.locator(".pdmux-shell")).toBeVisible();
  if (!query.includes("pageOnly")) await expect(page.locator("[data-pdmux-surface] textarea").first()).toBeAttached();
}

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

const panel = (page: Page): Locator => page.getByTestId("chat-panel");
/** The panel where it ends up: it slides in, and is measured once that is over. */
async function landed(page: Page): Promise<void> {
  await expect(panel(page)).toBeVisible();
  await panel(page).evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).then(() => undefined));
}
const view = (page: Page): Locator => page.getByTestId("chat-view");
const toggle = (page: Page): Locator => page.getByTestId("toggle-chat");
const composer = (page: Page): Locator => page.getByTestId("fake-composer");
const terminal = (page: Page, id: string): Locator => page.locator(`[data-pdmux-pane="${id}"] [data-pdmux-surface] textarea`);
const saved = async (page: Page): Promise<Record<string, unknown>> => JSON.parse((await page.locator("body").getAttribute("data-layout"))!) as Record<string, unknown>;
const box = async (locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> => (await locator.boundingBox())!;
/** What the terminals are fitted to: each pane's surface and the screen xterm drew in it. */
const sizes = (page: Page): Promise<string> =>
  page.locator("[data-pdmux-surface]").evaluateAll((all) =>
    all.map((one) => {
      const screen = one.querySelector(".xterm-screen")?.getBoundingClientRect();
      const own = one.getBoundingClientRect();
      return `${Math.round(own.width)}x${Math.round(own.height)}/${Math.round(screen?.width ?? 0)}x${Math.round(screen?.height ?? 0)}`;
    }).join(" "));
/** The sizes once they stop moving: the grid fits on a timer after a change of width. */
async function settled(page: Page): Promise<string> {
  let last = "";
  await expect.poll(async () => {
    const now = await sizes(page);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [300] }).toBe(true);
  return last;
}
const covers = (page: Page, at: { x: number; y: number }): Promise<string> =>
  page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-pdmux-region]")?.getAttribute("data-pdmux-region") ?? "", at);

test("[TC-PDCOORD-261] from 1200px the panel is the dock's column, over a dock that keeps what it showed", async ({ page }) => {
  await open(page, 1440, 900, "dockOpen");
  const dock = page.locator("[data-pdmux-region='dock']");
  await page.getByTestId("fake-dock").evaluate((element) => (element.parentElement!.querySelector<HTMLElement>("[data-testid='fake-dock']")!.scrollTop = 0));
  await page.getByTestId("fake-dock").evaluate((element) => { element.style.height = "100%"; element.scrollTop = 500; });
  const beside = await box(dock);
  const before = await settled(page);
  await toggle(page).click();
  await expect(panel(page)).toBeVisible();
  const chat = await box(panel(page));
  expect([chat.x, chat.width]).toEqual([beside.x, beside.width]);
  expect(chat.width).toBe(420);
  expect(chat.height).toBe(900);
  expect(await covers(page, { x: chat.x + chat.width / 2, y: chat.y + chat.height / 2 })).toBe("chat");
  expect(await settled(page), "the column was the dock's already").toBe(before);
  await shot(page, "column-1440-dock");
  await page.getByTestId("chat-close").click();
  await expect(panel(page)).toHaveCount(0);
  expect(await page.getByTestId("fake-dock").evaluate((element) => element.scrollTop)).toBe(500);
  expect(await saved(page)).toMatchObject({ dockOpen: true, filesOpen: false, chatOpen: false });
});

test("[TC-PDCOORD-261] with neither dock nor files open, the column opens for the chat and closes with it", async ({ page }) => {
  await open(page, 1440, 900);
  const terminals = page.locator("[data-pdmux-region='terminal']");
  const full = (await box(terminals)).width;
  await toggle(page).click();
  await expect(panel(page)).toBeVisible();
  expect((await box(terminals)).width).toBe(full - 426);
  expect((await box(panel(page))).x).toBe((await box(terminals)).x + full - 420);
  await shot(page, "column-1440");
  await toggle(page).click();
  await expect(panel(page)).toHaveCount(0);
  expect((await box(terminals)).width).toBe(full);
  expect(await saved(page)).toMatchObject({ dockOpen: false, filesOpen: false, chatOpen: false });
});

for (const [width, height] of [[900, 640], [1199, 800], [768, 1024]] as const) {
  test(`[TC-PDCOORD-264] at ${width}x${height} the panel lies over the terminals and no pane changes size`, async ({ page }) => {
    await open(page, width, height);
    const before = await settled(page);
    await toggle(page).click();
    await landed(page);
    const chat = await box(panel(page));
    expect(chat.x + chat.width).toBe(width);
    expect(chat.y, "under the toolbar").toBe(40);
    expect(chat.y + chat.height).toBe(height);
    expect(chat.width).toBe(Math.min(420, width - 56 - 120));
    expect(await covers(page, { x: chat.x + 20, y: chat.y + 20 })).toBe("chat");
    expect(await covers(page, { x: chat.x - 20, y: chat.y + 200 }), "the terminal beside it is not covered").toBe("terminal");
    await page.waitForTimeout(400);
    expect(await sizes(page)).toBe(before);
    await shot(page, `overlay-${width}x${height}`);
    await page.getByTestId("chat-close").click();
    expect(await sizes(page)).toBe(before);
  });
}

for (const [width, height] of [[390, 844], [320, 568]] as const) {
  test(`[TC-PDCOORD-265] at ${width}x${height} the panel is a sheet under the terminal header that resizes nothing`, async ({ page }) => {
    await open(page, width, height);
    const before = await settled(page);
    await page.getByTestId("phone-chat").click();
    await landed(page);
    const sheet = await box(panel(page));
    expect([sheet.x, sheet.width]).toEqual([0, width]);
    expect(Math.abs(sheet.y + sheet.height - height)).toBeLessThanOrEqual(1);
    expect(sheet.height).toBeLessThanOrEqual(Math.ceil(Math.max(height * 0.62, 440)));
    expect(sheet.y, "the header stays").toBeGreaterThanOrEqual(48);
    expect(await covers(page, { x: width / 2, y: sheet.y - 10 }), "the terminal above can be touched: no scrim").toBe("terminal");
    expect(await covers(page, { x: width / 2, y: height - 10 }), "the tabs are under the sheet").toBe("chat");
    expect(await sizes(page)).toBe(before);
    const box2 = await box(composer(page));
    expect(box2.y + box2.height).toBeLessThanOrEqual(height);
    // No name row: the header above says the session. The way to every chat is at the end of the filters.
    await expect(panel(page).locator("header")).toHaveCount(0);
    await expect(page.getByTestId("chat-list")).toHaveAttribute("href", "/terminals/conversations");
    await expect(page.getByTestId("chat-close")).toHaveCount(0);
    await shot(page, `sheet-${width}x${height}`);
    await page.getByTestId("chat-handle").click();
    await expect(panel(page)).toHaveCount(0);
  });
}

test("[TC-PDCOORD-265] the sheet's handle is 44px high under a finger", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page, 390, 844);
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat")));
  expect((await box(page.getByTestId("chat-handle"))).height).toBeGreaterThanOrEqual(44);
  await context.close();
});

// What Safari's address and tab bars leave of an iPhone on its side, measured on iOS 27: 750x290.
test("[TC-PDCOORD-428] on a phone on its side the sheet has no handle, and the header's button closes it", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 750, height: 290 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page, 750, 290);
  await page.getByTestId("phone-chat").click();
  await landed(page);
  await expect(page.getByTestId("chat-handle")).toBeHidden();
  const sheet = await box(panel(page));
  expect((await box(view(page))).y - sheet.y, "the chat starts where the sheet does").toBeLessThanOrEqual(1);
  const button = await box(page.getByTestId("phone-chat"));
  expect(button.y + button.height, "the button that closes it is above it").toBeLessThanOrEqual(sheet.y);
  await shot(page, "sheet-750x290");
  await page.getByTestId("phone-chat").click();
  await expect(panel(page)).toHaveCount(0);
  await context.close();
});

test("[TC-PDCOORD-265] the handle closes the sheet on a drag down, and the drag is the handle's only", async ({ page }) => {
  await open(page, 390, 844);
  await page.getByTestId("phone-chat").click();
  await landed(page);
  const drag = async (from: Locator, by: number): Promise<void> => {
    const at = await box(from);
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await page.mouse.down();
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2 + by, { steps: 5 });
    await page.mouse.up();
  };
  const top = (await box(panel(page))).y;
  await drag(page.getByTestId("fake-thread"), 200);
  await expect(panel(page)).toBeVisible();
  expect((await box(panel(page))).y).toBe(top);
  await drag(page.getByTestId("chat-handle"), 30);
  await expect(panel(page), "a short drag puts it back").toBeVisible();
  expect((await box(panel(page))).y).toBe(top);
  await drag(page.getByTestId("chat-handle"), 120);
  await expect(panel(page)).toHaveCount(0);
});

test("[TC-PDCOORD-265] in what a keyboard leaves visible the sheet shrinks and keeps the box to type in on screen", async ({ page }) => {
  await open(page, 390, 844);
  await page.getByTestId("phone-chat").click();
  await composer(page).focus();
  // The layout gives the shell the visible height while a keyboard is up; the viewport's own units stay.
  await page.locator(".pdmux-shell").evaluate((shell) => (shell.style.height = "400px"));
  await landed(page);
  const sheet = await box(panel(page));
  expect(Math.abs(sheet.y + sheet.height - 400)).toBeLessThanOrEqual(1);
  expect(sheet.y, "the sheet is no taller than what is left under the header").toBeGreaterThanOrEqual(48);
  const typing = await box(composer(page));
  expect(typing.y).toBeGreaterThan(sheet.y);
  expect(typing.y + typing.height).toBeLessThanOrEqual(400);
  await shot(page, "sheet-keyboard-390x400");
});

test("[TC-PDCOORD-260] opening, following and a notice leave the keyboard where it is, and the terminal takes what is typed", async ({ page }) => {
  await open(page, 1440, 900);
  await terminal(page, "p0").focus();
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat")));
  await expect(panel(page)).toBeVisible();
  await expect(terminal(page, "p0")).toBeFocused();
  await page.keyboard.type("echo still-here");
  await expect(page.locator("[data-pdmux-pane='p0'] .xterm-rows")).toContainText("echo still-here");
  // Another pane: the press gives it the keyboard, and the panel following it takes none away.
  await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  await expect(terminal(page, "p1")).toBeFocused();
});

test("[TC-PDCOORD-262] the panel shows the session of the pane in focus, and a pinned one stays", async ({ page }) => {
  await open(page, 1440, 900);
  await toggle(page).click();
  await expect(view(page)).toHaveAttribute("data-session", "$1");
  await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  const pin = page.getByTestId("chat-pin");
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(pin).toHaveAttribute("title", "Unpin");
  await page.locator("[data-pdmux-pane='p0'] [data-pdmux-surface]").click();
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  expect(await saved(page)).toMatchObject({ chatPin: "$2" });
  await shot(page, "pinned-1440");
  await pin.click();
  await expect(view(page)).toHaveAttribute("data-session", "$1");
  // A bare shell has no session to file messages under: the panel stays and says so.
  await page.locator("[data-pdmux-pane='p3'] [data-pdmux-surface]").click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId("chat-empty")).toBeVisible();
  await expect(pin).toHaveCount(0);
  await shot(page, "empty-1440");
});

test("[TC-PDCOORD-263] what was typed stays with its session through other panes and a close", async ({ page }) => {
  await open(page, 1440, 900);
  await toggle(page).click();
  await composer(page).fill("for the first");
  await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill("for the second");
  await page.locator("[data-pdmux-pane='p0'] [data-pdmux-surface]").click();
  await expect(composer(page)).toHaveValue("for the first");
  await page.getByTestId("chat-close").click();
  await toggle(page).click();
  await expect(composer(page)).toHaveValue("for the first");
  await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
  await expect(composer(page)).toHaveValue("for the second");
});

test("[TC-PDCOORD-256] what was typed for a session its host no longer reports is gone", async ({ page }) => {
  await open(page, 1440, 900);
  const report = (keys: string[]) => page.evaluate((ids) => {
    const sessions = ids.map((tmuxId) => ({ name: tmuxId, backend: "tmux", tmuxId, attached: 0, windows: 1 }));
    dispatchEvent(new CustomEvent("report", { detail: [{ id: "11111111-1111-4111-8111-111111111111", online: true, sessions }] }));
  }, keys);
  await report(["$1", "$2"]);
  await toggle(page).click();
  await composer(page).fill("for the first");
  await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
  await report(["$2"]);
  await page.locator("[data-pdmux-pane='p0'] [data-pdmux-surface]").click();
  await expect(composer(page)).toHaveValue("");
});

test("[TC-PDCOORD-256] an ended session whose id was given again is read as long as it is on screen, and never opened by that id", async ({ page }) => {
  await open(page, 1440, 900);
  const report = (...keys: string[]) => page.evaluate((ids) => {
    const sessions = ids.map((tmuxId) => ({ name: tmuxId, backend: "tmux", tmuxId, attached: 0, windows: 1 }));
    dispatchEvent(new CustomEvent("report", { detail: [{ id: "11111111-1111-4111-8111-111111111111", online: true, sessions }] }));
  }, keys);
  await report("$1", "$2");
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat")));
  for (const keys of [["$1"], ["$1", "$2"]]) await report(...keys);
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  // A phone's panel is another one, which is closed; the wide one is there again after it.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel(page)).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(view(page)).toHaveAttribute("data-session", "$1");
});

test("[TC-PDCOORD-320] a pinned chat stays when its session ends and when its id is another's, until it is unpinned", async ({ page }) => {
  await open(page, 1440, 900, "chatOpen&pinned");
  const report = (...keys: string[]) => page.evaluate((ids) => {
    const sessions = ids.map((tmuxId) => ({ name: tmuxId === "$2" ? "deploy" : tmuxId, backend: "tmux", tmuxId, attached: 0, windows: 1 }));
    dispatchEvent(new CustomEvent("report", { detail: [{ id: "11111111-1111-4111-8111-111111111111", online: true, sessions }] }));
  }, keys);
  const pin = page.getByTestId("chat-pin");
  await report("$1", "$2");
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  for (const keys of [["$1"], ["$1", "$2"]]) {
    await report(...keys);
    await page.locator("[data-pdmux-pane='p1'] [data-pdmux-surface]").click();
    await page.locator("[data-pdmux-pane='p0'] [data-pdmux-surface]").click();
    await expect(view(page)).toHaveAttribute("data-session", "$2");
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    await expect(pin).toBeEnabled();
    expect(await saved(page)).toMatchObject({ chatOpen: true, chatPin: null });
  }
  await pin.click();
  await expect(view(page)).toHaveAttribute("data-session", "$1");
  await expect(pin).toHaveAttribute("aria-pressed", "false");
});

test("[TC-PDCOORD-267] a saved layout opens the panel on its pin on a wide screen, and a phone neither reads nor writes it", async ({ page }) => {
  await open(page, 1440, 900, "chatOpen&pinned");
  await expect(view(page)).toHaveAttribute("data-session", "$2");
  await page.getByTestId("chat-close").click();
  expect(await saved(page)).toMatchObject({ chatOpen: false, chatPin: "$2" });
  await open(page, 390, 844, "chatOpen");
  await expect(panel(page)).toHaveCount(0);
  await page.getByTestId("phone-chat").click();
  await expect(panel(page)).toBeVisible();
  await page.getByTestId("chat-handle").click();
  expect(await saved(page)).toMatchObject({ chatOpen: true });
});

test("[TC-PDCOORD-268] the toolbar's button opens and closes the panel where it is, and counts only while closed", async ({ page }) => {
  await open(page, 1440, 900, "count=3");
  const address = page.url();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  const count = page.getByTestId("chat-count");
  await expect(count).toHaveText("3");
  await expect(count, "neutral: nothing here waits for an answer").toHaveClass(/bg-muted/);
  await expect(toggle(page)).toHaveAccessibleName("Chat panel, sessions with new messages: 3");
  await shot(page, "toolbar-count-1440");
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(count).toHaveCount(0);
  await toggle(page).click();
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(address);
  expect(await saved(page)).toMatchObject({ dockOpen: false, filesOpen: false });
});

for (const pointer of ["fine", "coarse"] as const) {
  test.describe(`${pointer} pointer`, () => {
    test.use({ hasTouch: pointer === "coarse" });
    for (const lang of ["en", "ko"]) {
      test(`[TC-PDWEB-614] a reconnecting row with a number on the chat button fits at every width, ${lang}`, async ({ page }) => {
        const row = page.getByTestId("terminal-toolbar");
        const seen = new Set<string>();
        for (const count of [0, 1, 12, 120]) {
          await open(page, 890, 626, `reconnecting&listClosed&pages=2&count=${count}&lang=${lang}`);
          await expect(page.getByTestId("relay-status")).toBeVisible();
          for (const width of [600, 656, 700, 744, 752, 768, 780, 800, 810, 820, 834, 844, 860, 875, 890, 912, 932, 960, 1000, 1024, 1100, 1180]) {
            await page.setViewportSize({ width, height: 626 });
            // Two frames: the row is measured by an observer.
            await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
            const at = `${pointer} ${lang} ${count} at ${width}px`;
            const found = await row.evaluate((element) => {
              const bar = element.getBoundingClientRect();
              const drawn = (node: Element): boolean => node.getClientRects().length > 0 && node.getBoundingClientRect().width > 0;
              const words = [...element.querySelectorAll("[data-testid^='toggle-'] [data-pdmux-toolbar-word='panel']")];
              const number = element.querySelector("[data-testid='chat-count']");
              const icon = element.querySelector("[data-testid='toggle-chat'] svg")!.getBoundingClientRect();
              const box = number?.getBoundingClientRect();
              const word = [...words].at(-1)!.getBoundingClientRect();
              return {
                over: element.scrollWidth - element.clientWidth,
                words: words.map(drawn),
                modes: [...element.querySelectorAll("[data-pdmux-toolbar-modes]")].filter(drawn).length,
                outside: [...element.querySelectorAll("button")].filter((node) => drawn(node) && (node.getBoundingClientRect().right > bar.right + 0.5 || node.getBoundingClientRect().left < bar.left - 0.5)).length,
                number: box && { text: number!.textContent, inside: box.left >= bar.left && box.right <= bar.right && box.top >= bar.top, overWord: word.width > 0 && box.left < word.right, overIcon: box.left < icon.right && box.bottom > icon.top },
              };
            });
            expect(found.over, `${at}: the row overflows`).toBeLessThanOrEqual(0);
            expect(found.outside, `${at}: buttons past the row`).toBe(0);
            expect(found.modes, `${at}: the split buttons or their menu`).toBe(1);
            expect(found.words, at).toHaveLength(3);
            expect(new Set(found.words).size, `${at}: the panel buttons' words go together`).toBe(1);
            if (count) {
              expect(found.number, `${at}: the number`).toMatchObject({ text: count > 99 ? "99+" : String(count), inside: true, overWord: false });
              expect(found.number!.overIcon, `${at}: over the icon only without the word`).toBe(!found.words[0]);
            } else expect(found.number, at).toBeUndefined();
            seen.add(`${count > 0} ${found.words[0]}`);
          }
        }
        // The sweep met both looks with a number, and with room nothing is folded.
        expect(seen).toContain("true true");
        expect(seen).toContain("true false");
        await open(page, 890, 626, `reconnecting&listClosed&pages=2&count=12&lang=${lang}`);
        await page.waitForTimeout(400);
        await shot(page, `toolbar-890-count-${pointer}-${lang}`);
        await expect(toggle(page)).toHaveAccessibleName(/12/);
      });

      test(`[TC-PDCOORD-268] at 1200px with the panel open the toolbar still fits its row, ${lang}`, async ({ page }) => {
        await open(page, 1200, 800, `chatOpen&count=120&lang=${lang}`);
        await page.waitForTimeout(400);
        const row = page.getByTestId("terminal-toolbar");
        expect(await row.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        // Every control is on the row and as large as the pointer needs.
        const least = pointer === "coarse" ? 44 : 32;
        for (const id of ["toggle-sidebar", "add-terminal", "toggle-dock", "toggle-files", "toggle-chat", "inbox-stand-in"]) {
          const size = await box(page.getByTestId(id));
          expect(Math.min(size.width, size.height), id).toBeGreaterThanOrEqual(least);
        }
        const button = await box(toggle(page));
        const bar = await box(row);
        expect(button.x + button.width).toBeLessThanOrEqual(bar.x + bar.width);
        await shot(page, `toolbar-1200-open-${pointer}-${lang}`);
        await toggle(page).click();
        await expect(page.getByTestId("chat-count")).toHaveText("99+");
        expect(await row.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      });
    }
  });
}

test("[TC-PDCOORD-269] Escape closes the panel only from inside it, and gives the keyboard to the terminal", async ({ page }) => {
  await open(page, 1440, 900);
  await toggle(page).click();
  await terminal(page, "p0").focus();
  await page.keyboard.press("Escape");
  await expect(panel(page), "Escape typed in the terminal is the terminal's").toBeVisible();
  await expect(terminal(page, "p0")).toBeFocused();
  // A menu inside the panel closes first, alone.
  await page.getByTestId("fake-menu").click();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeVisible();
  await composer(page).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(terminal(page, "p0")).toBeFocused();
  // A region, never a dialog.
  await toggle(page).click();
  await expect(page.getByRole("complementary", { name: "Chat" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("[TC-PDCOORD-260] the close button gives the keyboard back to the terminal", async ({ page }) => {
  await open(page, 1440, 900);
  await toggle(page).click();
  await composer(page).focus();
  await page.getByTestId("chat-close").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(terminal(page, "p0")).toBeFocused();
});

test("[TC-PDCOORD-263] a session named by its chat cannot be pinned", async ({ page }) => {
  await open(page, 1440, 900);
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat", { detail: { chat: "c1" } })));
  await expect(page.getByTestId("chat-pin")).toBeDisabled();
});

test("[TC-PDCOORD-306] beside a page that is not the terminals: its column from 1200px, over the page below that", async ({ page }) => {
  await open(page, 1440, 900, "pageOnly");
  const main = page.locator("[data-pdmux-region='page']");
  const full = (await box(main)).width;
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat")));
  await expect(panel(page)).toBeVisible();
  expect((await box(panel(page))).width).toBe(420);
  expect((await box(main)).width).toBe(full - 426);
  await shot(page, "page-1440");
  await open(page, 900, 640, "pageOnly");
  const width = (await box(main)).width;
  await page.evaluate(() => dispatchEvent(new CustomEvent("show-chat")));
  await landed(page);
  expect((await box(panel(page))).y, "no toolbar to stay under").toBe(0);
  expect((await box(main)).width).toBe(width);
  await shot(page, "page-900");
  // The page of every chat is the thread itself.
  await page.evaluate(() => dispatchEvent(new CustomEvent("go", { detail: "/terminals/conversations" })));
  await expect(panel(page)).toHaveCount(0);
});

for (const motion of ["no-preference", "reduce"] as const) {
  test(`[TC-PDCOORD-264] the panel slides in for 150ms at most, and not at all when motion is reduced (${motion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion });
    for (const [width, height] of [[900, 640], [390, 844]] as const) {
      await open(page, width, height);
      await (width < 600 ? page.getByTestId("phone-chat") : toggle(page)).click();
      const animation = await panel(page).evaluate((element) => [getComputedStyle(element).animationName, parseFloat(getComputedStyle(element).animationDuration)] as const);
      if (motion === "reduce") expect(animation[0]).toBe("none");
      else expect(animation[1]).toBeLessThanOrEqual(0.15);
    }
  });
}

/** The server a terminal window asks, with a host that runs the session of the window. */
async function serveWindow(page: Page): Promise<void> {
  const host = { id: HOST, label: "build-01", enabled: true, online: true, connected: true, sessions: [{ name: "checkout-api", backend: "tmux", tmuxId: "$3", attached: 1 }] };
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/fleet/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
    if (path === `/api/hosts/${HOST}`) return route.fulfill({ json: host });
    if (path === "/api/chat/unseen") return route.fulfill({ json: { sessions: [], asOf: new Date().toISOString() } });
    if (path === "/api/notes") return route.fulfill({ json: { sessions: [] } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/.*/, () => undefined);
}

for (const [width, height, lies] of [[1280, 800, "beside"], [800, 640, "over"], [390, 844, "sheet"]] as const) {
  test(`[TC-PDCOORD-266] a terminal window has the same panel for its session, ${lies} the terminal at ${width}px`, async ({ page }) => {
    await serveWindow(page);
    await page.setViewportSize({ width, height });
    await page.goto("/?part=window&path=/terminal");
    const surface = page.locator("[data-pdmux-surface]");
    await expect(page.locator("[data-pdmux-surface] textarea")).toBeAttached();
    await expect(panel(page)).toHaveCount(0);
    const before = await settled(page);
    await page.evaluate(() => dispatchEvent(new CustomEvent("open-chat")));
    await expect(view(page)).toHaveAttribute("data-session", "$3");
    await landed(page);
    const chat = await box(panel(page));
    const pane = await box(surface);
    if (lies === "beside") {
      expect(chat.width).toBe(420);
      expect(chat.x + chat.width).toBe(width);
      expect(pane.x + pane.width).toBeLessThanOrEqual(chat.x);
    } else {
      expect(await settled(page)).toBe(before);
      expect(chat.x + chat.width).toBe(width);
      expect(Math.abs(chat.y + chat.height - height)).toBeLessThanOrEqual(1);
      if (lies === "over") expect(chat.width).toBe(420);
      else expect(chat.height).toBeLessThanOrEqual(Math.ceil(height * 0.62));
    }
    // The window has no page of every chat to go to.
    await expect(page.getByTestId("chat-list")).toHaveCount(0);
    await shot(page, `window-${width}x${height}`);
    await composer(page).focus();
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator("[data-pdmux-surface] textarea")).toBeFocused();
  });
}

test.describe("somebody else signs in to the desktop app while a terminal window is open", () => {
  /** The app's server: whose layouts it shows now, and a stream that says so once when that changes. */
  async function openWindow(page: Page, set: string | null): Promise<{ become: (next: string) => Promise<void>; notice: () => Promise<void>; reads: () => number }> {
    await serveWindow(page);
    let now = set;
    let [reads, refuse, told] = [0, 0, 0];
    let says = "";
    await page.route("**/api/prefs", (route) => {
      reads += 1;
      if (refuse-- > 0) return route.fulfill({ status: 503, json: { success: false, error: { code: "UNAVAILABLE", message: "no" } } });
      return route.fulfill({ json: { ...(now ? { layoutSet: now } : {}), layouts: [], hostPrefs: {} } });
    });
    await page.route("**/api/fleet/events", (route) => {
      const body = says || 'data: {"type":"heartbeat"}\n\n';
      if (says) told += 1;
      says = "";
      return route.fulfill({ status: 200, contentType: "text/event-stream", body });
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?part=window&path=/terminal${set ? `&set=${set}` : ""}`);
    await expect(page.locator("[data-pdmux-surface] textarea")).toBeAttached();
    const notice = async (): Promise<void> => {
      const before = told;
      says = 'data: {"type":"layout.changed","name":"default","revision":1,"writer":null}\n\n';
      await expect.poll(() => told, { timeout: 20_000 }).toBe(before + 1);
    };
    return {
      reads: () => reads,
      notice,
      become: async (next) => {
        now = next;
        // The read after the notice fails: the next one has to come by itself.
        refuse = 1;
        await notice();
      },
    };
  }
  const openChat = async (page: Page): Promise<void> => {
    await page.evaluate(() => dispatchEvent(new CustomEvent("open-chat")));
    await expect(view(page)).toHaveAttribute("data-session", "$3");
  };

  test("[TC-PDDESKTOP-107] what one person wrote in its chat is not shown to the next one, and is there again with its writer", async ({ page }) => {
    const app = await openWindow(page, "account");
    await openChat(page);
    await composer(page).fill("for the first person only");
    for (const next of ["signed-out", "account:2"]) {
      await app.become(next);
      await expect(panel(page), `closed for ${next}`).toHaveCount(0);
      await openChat(page);
      await expect(composer(page)).toHaveValue("");
    }
    await composer(page).fill("the second one's");
    await app.become("account");
    await expect(panel(page)).toHaveCount(0);
    await openChat(page);
    await expect(composer(page)).toHaveValue("for the first person only");
  });

  test("[TC-PDDESKTOP-107] a change of the same person's layouts leaves the chat as it is", async ({ page }) => {
    const app = await openWindow(page, "account");
    await openChat(page);
    await composer(page).fill("half a sentence");
    await app.become("account");
    await expect.poll(app.reads).toBe(2);
    await expect(composer(page)).toHaveValue("half a sentence");
  });

  test("[TC-PDDESKTOP-107] a window of a server, which has one set for everybody, does not read the layouts", async ({ page }) => {
    const app = await openWindow(page, null);
    await app.notice();
    // The stream is dialled again after the notice: whatever it asked for is under way by then.
    await app.notice();
    expect(app.reads()).toBe(0);
  });
});

/** Pictures to look at, light and dark; taken only when asked for. */
for (const [width, height, touch] of [[1440, 900, false], [1200, 800, false], [900, 640, false], [768, 1024, true], [390, 844, true], [320, 568, true]] as const) {
  test.describe(`pictures ${width}x${height}`, () => {
    test.use({ hasTouch: touch });
    for (const [theme, query] of [["light", "lang=en"], ["dark", "lang=ko&dark"]] as const) {
      test(`[TC-PDCOORD-261] the panel at ${width}x${height} in ${theme} stays inside the screen`, async ({ page }) => {
        await open(page, width, height, query);
        await (width < 600 ? page.getByTestId("phone-chat") : toggle(page)).click();
        await landed(page);
        const chat = await box(panel(page));
        expect(chat.x).toBeGreaterThanOrEqual(0);
        expect(chat.x + chat.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await shot(page, `look-${width}x${height}-${theme}`);
      });
    }
  });
}
