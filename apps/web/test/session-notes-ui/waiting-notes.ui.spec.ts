import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import { announce, API, CART, everyKind, hostSays, idle, left, notify, read, serve, shownAutomation, type Found, type Server } from "./server";
import type { HostState } from "./shell.svelte";

/**
 * What the dashboard does about a note that waits in an idle session: the chat's button that has the session read
 * them, the switch that lets a note wake it, its row and the notice. The routes refuse what the real ones refuse.
 */
const HOST = "11111111-1111-4111-8111-111111111111";
const SIZES = { wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;
const IDLE: HostState = { session: { activity: { state: "idle", profile: "claude" } } };
const says = (state: string, more: object = {}): HostState => ({ session: { activity: { state, profile: "claude" }, ...more } }) as HostState;
const query = (host: HostState): string => `&host=${encodeURIComponent(JSON.stringify(host))}`;

const panel = (page: Page): Locator => page.getByTestId("chat-panel");
const thread = (page: Page): Locator => page.getByTestId("chat-thread");
const ask = (page: Page): Locator => page.getByTestId("chat-nudge-ask");
const draftSend = (page: Page): Locator => page.getByTestId("chat-composer").getByRole("button", { name: en.notes.send, exact: true });
const answer = (page: Page): Locator => page.locator("[data-pdmux-nudge]");
const reason = (page: Page): Locator => page.locator("[data-pdmux-nudge-hold]");

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function openPanel(page: Page, host: HostState = IDLE, more = ""): Promise<void> {
  await page.goto(`/?part=panel${query(host)}${more}`);
  await expect(thread(page)).toHaveAttribute("data-chat-state", "shown");
}

/** Nothing in `root` is cut, sticks out of the window, or lies on its neighbour. */
async function faults(page: Page, root: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const out = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    const box = document.querySelector<HTMLElement>(selector);
    if (!box) return [`no ${selector}`];
    const texts = [...box.querySelectorAll<HTMLElement>("button, p, [role^='menuitem']")].filter((element) => (element.textContent?.trim() || element.ariaLabel) && element.getBoundingClientRect().width > 0);
    for (const element of texts) {
      const { left: from, right, top, bottom } = element.getBoundingClientRect();
      const words = (element.textContent!.trim() || element.ariaLabel!).slice(0, 40);
      if (from < 0 || right > innerWidth + 0.5 || top < 0 || bottom > innerHeight + 0.5) out.push(`outside: ${words}`);
      if (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1) out.push(`cut: ${words}`);
    }
    texts.forEach((one, at) => {
      const a = one.getBoundingClientRect();
      for (const other of texts.slice(at + 1)) {
        if (one.contains(other) || other.contains(one)) continue;
        const b = other.getBoundingClientRect();
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) out.push(`overlap: ${one.textContent?.trim().slice(0, 24)} / ${other.textContent?.trim().slice(0, 24)}`);
      }
    });
    return out;
  }, root);
}
const NUDGE = "[data-testid='chat-nudge']";
/** What the circled i of "Wake it when a note arrives" says, and more while automated input is off. */
const WAKE = {
  en: { name: "Help: Wake it when a note arrives", what: "Other sessions can then make this one work, at most 3 times until somebody types here.", needs: "Allow automated input first." },
  ko: ((words) => ({ name: words.dash.helpFor.replace("{topic}", words.pdmux.pane.automation.wake.allow), what: words.pdmux.pane.automation.wake.what, needs: words.pdmux.pane.automation.wake.needs }))(
    JSON.parse(readFileSync(new URL("../../src/lib/i18n/catalogs/app/ko.json", import.meta.url), "utf8")) as { dash: { helpFor: string }; pdmux: { pane: { automation: { wake: Record<"allow" | "what" | "needs", string> } } } },
  ),
} as const;
const wakeHelp = (page: Page, lang: "en" | "ko" = "en"): Locator => page.getByRole("menuitem", { name: WAKE[lang].name, exact: true });
const KOREAN = (JSON.parse(readFileSync(new URL("../../src/lib/i18n/catalogs/app/ko.json", import.meta.url), "utf8")) as { notes: { nudge: { read: string; said: Record<string, string> } } }).notes.nudge;

test("[TC-PDCOORD-183] an idle session is asked with one press, and the chat says that it reads them", async ({ page }) => {
  await page.setViewportSize(SIZES.wide);
  const server = await serve(page, everyKind());
  await openPanel(page);
  await expect(ask(page)).toBeEnabled();
  await expect(answer(page)).toHaveText("pdmux types one fixed sentence into the terminal and sends it.");
  let go = (): void => {};
  server.hold = new Promise((resolve) => (go = resolve));
  await ask(page).click();
  await expect(answer(page)).toHaveText("Waiting for the session to answer…");
  await expect(ask(page)).toBeDisabled();
  go();
  await expect(answer(page)).toHaveText("The session started to read its notes.");
  expect(server.writes).toEqual([{ method: "POST", path: "/notes/nudge", body: { hostId: HOST, backend: "tmux", tmuxId: "$3" } }]);
  // It read them: nothing is left to ask for.
  server.notes = server.notes.map((note) => (note.to === API && !note.readAt ? { ...note, ...read("02:09") } : note));
  await announce(page);
  await expect(ask(page)).toHaveCount(0);
  // A note that came since is not among those: the button is back, and the old answer is gone.
  server.notes = [...server.notes, left("02:10", CART, API, "One more thing.")];
  await announce(page);
  await expect(ask(page)).toBeEnabled();
  await expect(answer(page)).toHaveText("pdmux types one fixed sentence into the terminal and sends it.");
});

for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDCOORD-206] once the notes are read the chat says so, not that it started (${lang})`, async ({ page }) => {
    const { read: done, said } = lang === "ko" ? KOREAN : { read: "The session read its notes.", said: { reading: "The session started to read its notes." } };
    const server = await serve(page, everyKind());
    await openPanel(page, IDLE, `&lang=${lang}`);
    await ask(page).click();
    await expect(answer(page)).toHaveText(said.reading!);
    server.notes = server.notes.map((note) => (note.to === API && !note.readAt ? { ...note, ...read("02:09") } : note));
    await announce(page);
    await expect(answer(page)).toHaveText(done);
    await shot(page, `nudge-read-${lang}`);
    // The keyboard stays where the answer is.
    await expect(answer(page)).toBeFocused();
  });
}

test("[TC-PDCOORD-183] with nothing unread there is nothing to ask for", async ({ page }) => {
  await serve(page, everyKind().map((note) => ({ ...note, ...read("02:05") })));
  await openPanel(page);
  await expect(page.getByTestId("chat-nudge")).toHaveCount(0);
});

test("[TC-PDCOORD-186] a session that cannot be asked now has the button off and the reason beside it, in words", async ({ page }) => {
  const server = await serve(page, everyKind());
  await openPanel(page);
  const held: [HostState, string][] = [
    [says("busy"), "The session is working. You can ask once it is done."],
    [says("idle", { activity: { state: "idle", background: { agents: 2, others: 0 } } }), "The session's subagents are still working. You can ask once they are done."],
    [says("waiting"), "The session asks a question. Answer it first."],
    [says("draft"), "Somebody is typing in this session."],
    [says("shell"), "No AI CLI runs in this session, so nothing there can read the notes."],
    [says("idle", { automation: { enabled: true, pending: null, lease: { leaseId: "l1", expiresAt: "2026-12-18T03:00:00Z", intervenedAt: null } } }), "A workflow or a tool holds this session."],
    [{ ...IDLE, connected: false }, "The host is not connected."],
    [{ session: {} }, "pdmux does not know what this session is doing."],
  ];
  for (const [state, words] of held) {
    await hostSays(page, state);
    await expect(reason(page)).toHaveText(words);
    await expect(ask(page)).toBeDisabled();
    const [said, button] = await Promise.all([reason(page), ask(page)].map((one) => one.boundingBox()));
    expect(said!.y, "the reason stands under its button").toBeGreaterThanOrEqual(button!.y + button!.height - 0.5);
  }
  await hostSays(page, IDLE);
  await expect(ask(page)).toBeEnabled();
  await expect(reason(page)).toHaveCount(0);
  expect(server.writes).toEqual([]);
});

test("[TC-PDCOORD-186] who may only look at a team's session is offered no button", async ({ page }) => {
  await serve(page, everyKind());
  const share = (level: string): HostState => ({ ...IDLE, sharing: { origin: "team", share: { teamId: "t1", teamName: "Core", level } } });
  await openPanel(page, share("view"));
  await page.getByTestId("chat-menu").click();
  await expect(page.getByTestId("chat-mark-read")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-nudge")).toHaveCount(0);
  await hostSays(page, share("operate"));
  await expect(ask(page)).toBeEnabled();
});

/** The Korean sentences, by the catalogue's keys. */

const OUTCOMES: [string, Partial<Found>, string, string, string][] = [
  ["busy", { state: "busy" }, "refused", "Nothing was sent: the session was working.", "working"],
  ["draft", { state: "draft" }, "refused", "Nothing was sent: somebody was typing in this session.", "typing"],
  ["changed", { agent: "NOT_READY" }, "refused", "Nothing was sent: the session was no longer idle.", "changed"],
  ["leased", { gate: "leased" }, "refused", "Nothing was sent: a workflow or a tool holds this session.", "leased"],
  ["old-agent", { gate: "oldAgent" }, "refused", "Nothing was sent: the host's agent is too old. Update it first.", "oldAgent"],
  ["not-allowed", { caller: "view" }, "refused", "Nothing was sent: you may not type into this session.", "notAllowed"],
  ["not-in-time", { agent: "AGENT_BUSY" }, "refused", "Nothing was sent: the session could not be reached in time.", "notInTime"],
  ["unsure", { agent: "SUBMIT_UNCONFIRMED" }, "unsure", "Nobody can tell whether it arrived. Look at the terminal before you ask again.", "unsure"],
];
for (const [name, found, kind, english, key] of OUTCOMES) {
  test(`[TC-PDCOORD-${found.state === "draft" ? "185" : name === "unsure" ? "190" : "186"}] ${name}: what came of it is said in both languages, and never as a success`, async ({ page }) => {
    // The page still thinks that the session is idle: the server knows better.
    await serve(page, everyKind(), { session: idle(found) });
    for (const [lang, words] of [["en", english], ["ko", KOREAN.said[key]!]] as const) {
      await openPanel(page, IDLE, `&lang=${lang}`);
      await ask(page).click();
      await expect(answer(page)).toHaveAttribute("data-pdmux-nudge", kind);
      await expect(answer(page)).toHaveText(words);
      const [said, plain] = await Promise.all([answer(page), page.getByTestId("chat-note-text").first()].map((one) => one.evaluate((element) => getComputedStyle(element).color)));
      expect(said).not.toBe(plain);
      await expect(ask(page)).toBeEnabled();
    }
  });
}

test("[TC-PDCOORD-190] one nobody has heard of yet says that it went out, and then what came of it", async ({ page }) => {
  const server: Server = await serve(page, everyKind(), { session: idle({ agent: null }) });
  await openPanel(page);
  await ask(page).click();
  await expect(answer(page)).toHaveText("It went out. Waiting to hear whether it arrived…");
  await expect(ask(page)).toBeDisabled();
  server.session.agent = "ok";
  await expect(answer(page)).toHaveText("The session started to read its notes.");
  // A server that cannot be reached says nothing about the session either.
  await page.unroute("**/api/**");
  await page.route("**/api/notes/nudge", (route) => route.abort());
  await ask(page).click();
  await expect(answer(page)).toHaveText("Nobody can tell whether it arrived. Look at the terminal before you ask again.");
});

/**
 * Presses the button where it is, as a finger does, and says whether the thread stayed where it was. `click()` may scroll
 * the thread first; on a small screen the button can be above what is in view, and then a person scrolls to it too.
 */
async function pressInPlace(page: Page, finger: boolean): Promise<boolean> {
  await expect(ask(page)).toBeEnabled();
  await page.evaluate(() => Promise.all(document.getAnimations().map((one) => one.finished)));
  const [button, view] = await Promise.all([ask(page), thread(page)].map((one) => one.boundingBox()));
  if (button!.y < view!.y) {
    await ask(page).click();
    return false;
  }
  const at = [button!.x + button!.width / 2, button!.y + button!.height / 2] as const;
  await (finger ? page.touchscreen.tap(...at) : page.mouse.click(...at));
  return true;
}

/** Every state of the button, with the page's host and the server's as they are then. */
const STATES: [string, HostState, Partial<Found> | null, string?][] = [
  ["idle", IDLE, null],
  ["busy", says("busy"), null],
  ["subagents", says("idle", { activity: { state: "idle", background: { agents: 2, others: 0 } } }), null],
  ["leased", says("idle", { automation: { enabled: true, pending: null, lease: { leaseId: "l1", expiresAt: "2026-12-18T03:00:00Z", intervenedAt: null } } }), null],
  ["shell", says("shell"), null],
  ["waiting", IDLE, { agent: null }],
  ["done", IDLE, {}],
  ["refused", IDLE, { state: "busy" }],
  ["refused-old-session", IDLE, { gate: "oldAgent" }],
  ["unknown", IDLE, { agent: "SUBMIT_UNCONFIRMED" }],
];
for (const [size, viewport] of Object.entries({ ...SIZES, small: { width: 320, height: 568 } })) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDCOORD-190] the button and every answer are whole at ${viewport.width}px, ${lang}`, async ({ browser, baseURL }) => {
      const finger = viewport.width < 600;
      const context = await browser.newContext({ viewport, baseURL, hasTouch: finger, isMobile: finger, locale: "en-US", timezoneId: "UTC" });
      const page = await context.newPage();
      const server = await serve(page, everyKind());
      for (const [name, host, found] of STATES) {
        server.session = idle(found ?? {});
        await openPanel(page, host, `&lang=${lang}`);
        let still = true;
        if (found) {
          still = await pressInPlace(page, finger);
          await expect(answer(page)).toHaveAttribute("data-pdmux-nudge", { waiting: "sent", done: "reading", unknown: "unsure" }[name] ?? "refused");
        }
        // Under the newest note, at the end the thread opened at and stays at as the answer grows.
        // First of all: the box goes there in the frame after the button is put in, and before that it is out of the window.
        if (still) await expect.poll(() => thread(page).evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight), { message: `${name} ${size} ${lang}: not at the end` }).toBeLessThan(2);
        expect(await faults(page, NUDGE), `${name} ${size} ${lang}`).toEqual([]);
        // It stands under a note, on that note's side: one edge for both.
        const note = page.locator("li").filter({ has: page.getByTestId("chat-nudge") }).getByTestId("chat-note");
        const [button, under] = await Promise.all([ask(page), note].map((one) => one.boundingBox()));
        const right = (await note.getAttribute("data-side")) === "mine";
        expect(Math.abs(right ? button!.x + button!.width - under!.x - under!.width : button!.x - under!.x), `${name} ${size} ${lang}`).toBeLessThan(1);
        if (finger) expect(button!.height).toBeGreaterThanOrEqual(43.5);
        await shot(page, `nudge-${name}-${size}-${lang}`);
      }
      // Who may not operate the session sees the chat without it.
      await openPanel(page, { ...IDLE, sharing: { origin: "team", share: { teamId: "t1", teamName: "Core", level: "view" } } }, `&lang=${lang}`);
      await expect(page.getByTestId("chat-nudge")).toHaveCount(0);
      await shot(page, `nudge-no-permission-${size}-${lang}`);
      await context.close();
    });
  }
}

test("[TC-PDCOORD-190] the panel has one filled button, and reads the same in the dark", async ({ page }) => {
  await serve(page, everyKind(), { session: idle({ state: "busy" }) });
  for (const [size, viewport] of Object.entries(SIZES)) {
    await page.setViewportSize(viewport);
    await openPanel(page, IDLE, "&dark");
    const primary = await draftSend(page).evaluate((button) => getComputedStyle(button).backgroundColor);
    const filled = await panel(page).getByRole("button").evaluateAll((buttons, colour) => buttons.filter((button) => getComputedStyle(button).backgroundColor === colour).map((button) => button.textContent!.trim()), primary);
    expect(filled).toEqual([en.notes.send]);
    await ask(page).click();
    await expect(answer(page)).toHaveAttribute("data-pdmux-nudge", "refused");
    expect(await faults(page, NUDGE)).toEqual([]);
    await shot(page, `nudge-refused-${size}-dark`);
  }
});

test("[TC-PDCOORD-190] what comes under the notes shows, also when it comes before the event of the last scroll", async ({ page }) => {
  await page.setViewportSize(SIZES.wide);
  await serve(page, everyKind());
  await page.goto(`/?part=panel${query(says("idle"))}`);
  await expect(ask(page)).toBeEnabled();
  const below = (): Promise<number> => thread(page).evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);
  await expect.poll(below).toBeLessThan(2);
  const grow = (px: number): Promise<void> => page.getByTestId("chat-nudge").evaluate((block, height) => {
    block.style.paddingBottom = `${height}px`;
    block.closest("[data-testid='chat-thread']")!.dispatchEvent(new Event("scroll"));
  }, px);
  await grow(80);
  await expect.poll(below).toBeLessThan(2);
  // A person who scrolled away is left where they are.
  await thread(page).evaluate((box) => box.scrollTo({ top: 0 }));
  await page.waitForTimeout(100);
  await grow(160);
  await page.waitForTimeout(100);
  expect(await thread(page).evaluate((box) => box.scrollTop)).toBe(0);
});

test("[TC-PDCOORD-198] the switch that lets a note wake the session says what it allows, and waits for automated input", async ({ page }) => {
  const server = await serve(page, everyKind());
  const automation = (): HostState => says("idle", { automation: { ...shownAutomation(server), lease: null, pending: null } });
  const open = async (): Promise<void> => {
    await page.locator("[data-pdmux-pane-more]").click();
    await expect(page.getByTestId("pane-actions-menu")).toBeVisible();
  };
  const wake = page.locator("[data-pdmux-wake-switch]");
  await page.goto(`/?part=pane${query(automation())}`);
  await open();
  await expect(wake).toHaveAttribute("aria-disabled", "true");
  await expect(wake).toHaveAttribute("aria-checked", "false");
  await expect(wake).toHaveAccessibleDescription(`${WAKE.en.what} ${WAKE.en.needs}`);
  await page.locator("[data-pdmux-automation-switch]").click();
  await expect.poll(() => server.automation).toMatchObject({ enabled: true, wakeOnNotes: false });
  await hostSays(page, automation());
  await open();
  // The organization's default is off here, so it stays off once automated input is on.
  await expect(wake).toHaveAttribute("aria-checked", "false");
  await expect(wake).toHaveAccessibleDescription(WAKE.en.what);
  await wake.click();
  await expect.poll(() => server.automation).toMatchObject({ enabled: true, wakeOnNotes: true });
  await hostSays(page, automation());
  await open();
  await expect(wake).toHaveAttribute("aria-checked", "true");
  expect(server.writes.map((write) => write.body)).toEqual([
    { backend: "tmux", tmuxId: "$3", enabled: true },
    { backend: "tmux", tmuxId: "$3", wakeOnNotes: true },
  ]);
  // Turned off elsewhere since: the page says that it did not work, and the switch is as it was.
  server.automation = { ...server.automation, enabled: false };
  await hostSays(page, says("idle", { automation: { enabled: true, wakeOnNotes: false, lease: null, pending: null } }));
  await wake.click();
  await expect(page.getByText("Could not change whether notes wake this session")).toBeVisible();
});

test("[TC-PDCOORD-198] the switch is not there for a team's session, nor from a server that does not know it", async ({ page }) => {
  await serve(page, everyKind());
  const allowed = { automation: { enabled: true, wakeOnNotes: false, lease: null, pending: null } };
  for (const host of [
    { ...says("idle", allowed), sharing: { origin: "team", share: { teamId: "t1", teamName: "Core", level: "operate" } } },
    says("idle", { automation: { enabled: true, lease: null, pending: null } }),
  ]) {
    await page.goto(`/?part=pane${query(host)}`);
    await page.locator("[data-pdmux-pane-more]").click();
    await expect(page.locator("[data-pdmux-automation-switch]")).toBeVisible();
    await expect(page.locator("[data-pdmux-wake-switch]")).toHaveCount(0);
    await expect(wakeHelp(page)).toHaveCount(0);
  }
});

for (const [size, viewport] of Object.entries(SIZES)) {
  test(`[TC-PDCOORD-198] the pane's menu is whole with the switch at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await serve(page, everyKind());
    for (const lang of ["en", "ko"] as const) {
      for (const [name, automation] of [["unread", undefined], ["off", { enabled: false, wakeOnNotes: false, lease: null, pending: null }], ["allowed", { enabled: true, wakeOnNotes: false, lease: null, pending: null }], ["on", { enabled: true, wakeOnNotes: true, lease: null, pending: null }]] as const) {
        await page.goto(`/?part=pane${query(says("idle", { automation }))}&lang=${lang}${name === "on" ? "&dark" : ""}`);
        await page.locator("[data-pdmux-pane-more]").click();
        await expect(page.locator("[data-pdmux-wake-switch]")).toBeVisible();
        await page.waitForTimeout(200);
        expect(await faults(page, "[data-testid='pane-actions-menu']"), `${name} ${lang}`).toEqual([]);
        // The circled i is at the end of the switch's own row.
        const [row, info] = await Promise.all([page.locator("[data-pdmux-wake-switch]").boundingBox(), wakeHelp(page, lang).boundingBox()]);
        expect(Math.abs(row!.y + row!.height / 2 - info!.y - info!.height / 2), `${name} ${lang}`).toBeLessThan(1);
        expect(info!.x, `${name} ${lang}`).toBeGreaterThanOrEqual(row!.x + row!.width - 0.5);
        await shot(page, `wake-${name}-${size}-${lang}`);
      }
    }
  });
}

test("[TC-PDWEB-503] what waking means is behind the circled i of its row, and the menu stays while it is read", async ({ page, browser }) => {
  const allowed = { automation: { enabled: true, wakeOnNotes: false, lease: null, pending: null } };
  const off = { automation: { enabled: false, wakeOnNotes: false, lease: null, pending: null } };
  const menu = (on: Page): Locator => on.getByTestId("pane-actions-menu");
  const said = (on: Page): Locator => on.getByTestId("info-hint-content");
  const finger = await (await browser.newContext({ hasTouch: true, isMobile: true, viewport: SIZES.phone })).newPage();
  await page.setViewportSize(SIZES.wide);
  for (const [on, size] of [[page, "wide"], [finger, "phone"]] as const) {
    await serve(on, everyKind());
    for (const lang of ["en", "ko"] as const) {
      for (const [name, state, dark] of [["off", off, ""], ["allowed", allowed, "&dark"]] as const) {
        await on.goto(`/?part=pane${query(says("idle", state))}&lang=${lang}${dark}`);
        const more = on.locator("[data-pdmux-pane-more]");
        await (size === "wide" ? more.click() : more.tap());
        await expect(on.locator("[data-pdmux-wake-switch]")).toBeVisible();
        // Nothing of it is drawn until it is asked for.
        expect(await menu(on).innerText()).not.toContain(WAKE[lang].what);
        expect(await menu(on).innerText()).not.toContain(WAKE[lang].needs);
        const info = wakeHelp(on, lang);
        await (size === "wide" ? info.hover() : info.tap());
        await expect(said(on)).toContainText(WAKE[lang].what);
        if (name === "off") await expect(said(on)).toContainText(WAKE[lang].needs);
        else await expect(said(on)).not.toContainText(WAKE[lang].needs);
        await expect(menu(on)).toBeVisible();
        const box = (await said(on).boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(SIZES[size].width);
        await shot(on, `wake-hint-${name}-${size}-${lang}`);
        await on.keyboard.press("Escape");
        await expect(said(on)).toHaveCount(0);
        await expect(menu(on)).toBeVisible();
      }
    }
  }
  await finger.context().close();
  // By the keyboard, also while the switch itself cannot be turned: the arrow keys go past it to its circled i.
  await page.goto(`/?part=pane${query(says("idle", off))}`);
  await page.locator("[data-pdmux-pane-more]").focus();
  await page.keyboard.press("Enter");
  const info = wakeHelp(page);
  // The focus moves a moment after the key: a second key before that would go past the item.
  await expect(menu(page).getByRole("menuitem").first()).toBeFocused();
  const focused = (): Promise<string | undefined> => page.evaluate(() => document.activeElement?.id);
  for (let step = 0; step < 12 && !(await info.evaluate((element) => element === document.activeElement)); step += 1) {
    const before = await focused();
    await page.keyboard.press("ArrowDown");
    await expect.poll(focused).not.toBe(before);
  }
  await expect(info).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(said(page)).toContainText(WAKE.en.needs);
  await expect(menu(page)).toBeVisible();
});

test("[TC-PDWEB-513] on a phone of 320px the switch, its circled i and the items around them are 44px and nothing is cut", async ({ browser }) => {
  const page = await (await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } })).newPage();
  await serve(page, everyKind());
  for (const lang of ["en", "ko"] as const) {
    await page.goto(`/?part=pane${query(says("idle"))}&lang=${lang}`);
    await page.locator("[data-pdmux-pane-more]").tap();
    await expect(wakeHelp(page, lang)).toBeVisible();
    await page.waitForTimeout(250);
    const small = await page.locator("[data-testid='pane-actions-menu'] [role^='menuitem']").evaluateAll((all) => all.filter((one) => Math.min(one.getBoundingClientRect().width, one.getBoundingClientRect().height) < 43.9).map((one) => one.textContent!.trim() || one.ariaLabel));
    expect(small, lang).toEqual([]);
    // Its host has not reported this session: both switches have a circled i, the most this menu shows.
    for (const item of ["[data-pdmux-automation-switch]", "[data-pdmux-wake-switch]"]) {
      const cut = await page.locator(item).evaluate((one) => one.scrollWidth - one.clientWidth);
      expect(cut, `${item} ${lang}`).toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth), lang).toBe(320);
    await shot(page, `wake-320-${lang}`);
  }
  await page.context().close();
});

test("[TC-PDWEB-501] a pane's menu names each thing it does once, on a phone and in a narrow pane", async ({ page }) => {
  await serve(page, everyKind());
  for (const viewport of Object.values(SIZES)) {
    await page.setViewportSize(viewport);
    await page.goto(`/?part=pane${query(says("idle"))}&lang=en`);
    await page.locator("[data-pdmux-pane-more]").click();
    const items = page.locator("[data-testid='pane-actions-menu'] [role^='menuitem']");
    await expect(items.filter({ hasText: "Scroll back through this session" })).toHaveCount(1);
    // A circled i has its name in words nowhere on the page.
    const names = await items.evaluateAll((all) => all.map((one) => one.textContent!.trim() || one.ariaLabel));
    expect(names.filter((name, at) => names.indexOf(name) !== at), `${viewport.width}px`).toEqual([]);
  }
});

test("[TC-PDCOORD-181] a row's number is neutral, whatever the session does, and calls nobody", async ({ page }) => {
  await serve(page, everyKind());
  const count = page.locator("[data-pdmux-chat-unread]");
  for (const [part, viewport] of [["list", SIZES.wide], ["head", SIZES.phone]] as const) {
    await page.setViewportSize(viewport);
    await page.goto(`/?part=${part}${query(says("busy"))}`);
    if (part === "head") await page.getByTestId("phone-session-button").click();
    await expect(count).toHaveAttribute("data-pdmux-chat-unread", "2");
    await expect(count.locator("[data-pdmux-chat-count='unseen']")).toHaveText("2");
    await expect(count.locator("[data-attention-count]")).toHaveCount(0);
    await shot(page, `row-busy-${part}`);
    await hostSays(page, IDLE);
    await expect(count.locator("[data-attention-count]")).toHaveCount(0);
    await shot(page, `row-idle-${part}`);
    // Not among the sessions that need a person.
    await expect(page.getByTestId("session-list-attention")).toHaveCount(0);
  }
});

/** `note.waiting` as the server's feed gives it (`note-waiting.ts`, `notice-copy.ts`). */
const waits = (id: string): unknown => ({
  id, kind: "note.waiting", at: "2026-12-18T02:09:00.000Z", hostId: HOST, hostName: "build-01", session: { key: "$3", name: "checkout-api", program: "claude" }, url: "/terminals",
  text: { en: { title: "A note waits for checkout-api on build-01", body: "web-cart left it." }, ko: { title: "checkout-api", body: "web-cart" } },
});

type Made = { made: { tag: string; title: string; open: boolean; press: () => void }[] };
/** Presses the newest of the browser's notifications. */
const press = (page: Page): Promise<void> => page.evaluate(() => (window as unknown as Made).made.at(-1)!.press());

/** The browser's notifications, kept where the spec can see and press them; answers with each one's tag and whether it still shows. */
async function browserNotices(page: Page): Promise<() => Promise<[string, boolean][]>> {
  await page.addInitScript(() => {
    const made: { tag: string; title: string; open: boolean; press: () => void }[] = [];
    class Shown {
      static permission = "granted";
      onclick: (() => void) | null = null;
      private readonly entry;
      constructor(title: string, options: { tag: string }) {
        this.entry = { tag: options.tag, title, open: true, press: () => this.onclick?.() };
        made.push(this.entry);
      }
      close(): void {
        this.entry.open = false;
      }
    }
    Object.assign(window, { Notification: Shown, made });
  });
  return () => page.evaluate(() => (window as unknown as Made).made.map(({ tag, open }) => [tag, open] as [string, boolean]));
}

test("[TC-PDCOORD-182] the notice of a waiting note has its switch, opens the session's notes, and goes once they are read", async ({ page }) => {
  const made = await browserNotices(page);
  const server = await serve(page, everyKind());
  await page.goto(`/?part=notices${query(IDLE)}`);
  const device = page.getByTestId("notice-device");
  const own = page.getByTestId("notice-kind-note");
  await expect(own).toBeDisabled();
  await device.click();
  await expect(own).toBeEnabled();
  await expect(own).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("[data-notice-kind='note']")).toContainText("A session idle for a minute has unread notes");
  await shot(page, "notice-settings");
  const tell = async (entry: Server["feed"][number]): Promise<void> => {
    server.feed.push(entry);
    const before = server.reads.length;
    await notify(page);
    await expect.poll(() => server.reads.length).toBeGreaterThan(before);
  };

  await tell({ items: [waits("n1")] });
  await expect.poll(made).toEqual([["n1", true]]);
  await expect(panel(page)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as Made).made[0]!.press());
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId("chat-head").getByRole("heading")).toHaveText("checkout-api");
  await expect(ask(page)).toBeEnabled();

  // Looking at those notes: nothing new to call for. Closed again, the next one is shown, and goes when it was read.
  await tell({ items: [waits("n2")] });
  await page.getByTestId("chat-close").click();
  await expect(panel(page)).toHaveCount(0);
  // What the chat showed is not told again: the next notice is about a note that came since.
  server.notes = [...server.notes, left("02:10", CART, API, "One more.")];
  const counted = (): number => server.reads.filter((read) => read.startsWith("/chat/unseen")).length;
  const before = counted();
  await announce(page);
  await expect.poll(counted).toBeGreaterThan(before);
  await page.waitForTimeout(200);
  await tell({ items: [waits("n3")] });
  await expect.poll(made).toEqual([["n1", false], ["n3", true]]);
  await tell({ items: [], withdrawn: ["n3"] });
  await expect.poll(made).toEqual([["n1", false], ["n3", false]]);

  await own.click();
  await tell({ items: [waits("n4")] });
  await page.waitForTimeout(200);
  expect((await made()).map(([tag]) => tag)).toEqual(["n1", "n3"]);
});

test("[TC-PDCOORD-205] a note being written stays when a notice is pressed, for the same session and for another", async ({ page }) => {
  const made = await browserNotices(page);
  const server = await serve(page, everyKind());
  await page.goto(`/?part=notices${query(IDLE)}`);
  await page.getByTestId("notice-device").click();
  const draft = panel(page).getByRole("textbox");
  const tell = async (id: string, key = "$3"): Promise<void> => {
    const item = waits(id) as { session: object };
    server.feed.push({ items: [{ ...item, session: { ...item.session, key } }] });
    // Another window is in front, so this one shows the notice though the panel is open.
    await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }));
    await notify(page);
    await expect.poll(async () => (await made()).at(-1)?.[0]).toBe(id);
    await press(page);
  };
  await tell("n1");
  await draft.fill("Half a thought about the tota");
  await tell("n2");
  await expect(panel(page)).toBeVisible();
  await expect(draft).toHaveValue("Half a thought about the tota");
  await tell("n3", "$7");
  await expect(draft).toHaveValue("");
  await draft.fill("For the other one");
  await tell("n4");
  await expect(draft).toHaveValue("Half a thought about the tota");
  // What was left is gone from here, and does not come back.
  await draftSend(page).click();
  await expect(draft).toHaveValue("");
  await tell("n5", "$7");
  await expect(draft).toHaveValue("For the other one");
  await tell("n6");
  await expect(draft).toHaveValue("");
});

test("[TC-PDCOORD-205] a note begun before the chat was read is still a note, though an AI runs in the session", async ({ page }) => {
  const made = await browserNotices(page);
  const server = await serve(page, everyKind());
  await page.goto(`/?part=notices${query(IDLE)}`);
  await page.getByTestId("notice-device").click();
  let go = (): void => {};
  server.reading = new Promise((resolve) => (go = resolve));
  server.feed.push({ items: [waits("n1")] });
  await notify(page);
  await expect.poll(async () => (await made()).at(-1)?.[0]).toBe("n1");
  await press(page);
  await expect(thread(page)).toHaveAttribute("data-chat-state", "reading");
  await panel(page).getByRole("textbox").fill("Half a thought");
  go();
  await expect(thread(page)).toHaveAttribute("data-chat-state", "shown");
  await draftSend(page).click();
  await expect.poll(() => server.writes.map((write) => write.path)).toEqual(["/notes"]);
});

test("[TC-PDCOORD-190] closing the panel takes no request back, and the key that asked goes on from the answer", async ({ page }) => {
  const server = await serve(page, everyKind());
  await page.goto(`/?part=notices${query(IDLE)}`);
  const made = await browserNotices(page);
  await page.reload();
  await page.getByTestId("notice-device").click();
  const open = async (id: string): Promise<void> => {
    server.feed.push({ items: [waits(id)] });
    await notify(page);
    await expect.poll(async () => (await made()).at(-1)?.[0]).toBe(id);
    await press(page);
    await expect(ask(page)).toBeVisible();
  };
  await open("n1");
  let go = (): void => {};
  server.hold = new Promise((resolve) => (go = resolve));
  await ask(page).press("Enter");
  await expect(answer(page)).toHaveText("Waiting for the session to answer…");
  await expect(ask(page)).toBeDisabled();
  await expect(ask(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByTestId("chat-close").click();
  await expect(panel(page)).toHaveCount(0);
  // The same notice, pressed again: a new one for a note the chat already showed would not be made.
  await press(page);
  await expect(ask(page)).toBeVisible();
  await expect(answer(page)).toHaveText("Waiting for the session to answer…");
  go();
  await expect(answer(page)).toHaveText("The session started to read its notes.");
  expect(server.writes.filter((write) => write.path === "/notes/nudge")).toHaveLength(1);

  await ask(page).press("Enter");
  await expect(answer(page)).toBeFocused();
  server.notes = server.notes.map((note) => (note.to === API && !note.readAt ? { ...note, ...read("02:09") } : note));
  await announce(page);
  await expect(ask(page)).toHaveCount(0);
  await expect(answer(page)).toBeFocused();
});

test("[TC-PDCOORD-182] a pane on screen keeps no note's notice quiet, also one of another server's session", async ({ page }) => {
  const made = await browserNotices(page);
  const server = await serve(page, everyKind());
  for (const [n, host] of [[0, IDLE], [1, { ...IDLE, origin: { kind: "server" } }]] as const) {
    server.feed.length = 0;
    await page.goto(`/terminals?part=notices&pane${query(host)}`);
    if (n === 0) await page.getByTestId("notice-device").click();
    await expect(page.getByTestId("notice-device")).toHaveAttribute("aria-checked", "true");
    await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true }));
    // What the session itself shows is in that pane, so it stays quiet; the note is not.
    server.feed.push({ items: [{ ...(waits("s1") as object), kind: "session.waiting" }, waits("n1")] });
    await notify(page);
    await expect.poll(made).toEqual([["n1", true]]);
  }
});

test("[TC-PDCOORD-182] a notice of a session that ended since opens that session's notes", async ({ page }) => {
  const made = await browserNotices(page);
  // Its number had a session before the one that has it now.
  const then = { ...API, key: `${HOST}/$3/2026-12-18T02:05:00.000Z`, ended: true, endedAt: "2026-12-18T02:05:00.000Z" } as typeof API;
  const server = await serve(page, [left("02:03", CART, then, "Of then."), ...everyKind()]);
  await page.goto(`/?part=notices${query(IDLE)}`);
  await page.getByTestId("notice-device").click();
  server.feed.push({ items: [{ ...(waits("n1") as object), at: "2026-12-18T02:04:00.000Z" }] });
  await notify(page);
  await expect.poll(made).toEqual([["n1", true]]);
  await press(page);
  await expect(page.getByTestId("chat-composer-ended")).toBeVisible();
  await expect(thread(page)).toContainText("Of then.");
  await expect(thread(page)).not.toContainText("One commit, please.");
});
