import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { contrast } from "../contrast";
import { API, CART, everyKind, left, serve } from "./server";
import type { HostState } from "./shell.svelte";

/** What a session's row says beside its name: the notes that wait in it, whatever it does, and what it does. */
const now = Date.parse("2026-12-18T02:10:00Z") / 1000;
const does = (state: string, minutes = 26): HostState => ({ session: { activity: { state, profile: "claude", since: now - minutes * 60 } } }) as HostState;
const phases = (lang: string) => (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { pdmux: { pane: { phase: Record<"needs" | "done", string> } } }).pdmux.pane.phase;
const WORDS = { en: phases("en"), ko: phases("ko") } as const;
type Lang = keyof typeof WORDS;

async function open(page: Page, part: "list" | "head", state: HostState, lang: Lang, dark = false, more = ""): Promise<Locator> {
  await page.goto(`/?part=${part}&lang=${lang}${dark ? "&dark" : ""}&host=${encodeURIComponent(JSON.stringify(state))}${more}`);
  if (part === "head") await page.getByTestId("phone-session-button").click();
  const row = part === "list" ? page.locator("[data-pdmux-session='checkout-api']") : page.locator("[data-pdmux-phone-session='checkout-api']");
  await expect(row).toBeVisible();
  return row;
}
async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}
/** Two unread notes wait for the session, as in `everyKind`, and one more. */
const notes = () => [...everyKind(), left("02:05", CART, API, "Which branch?")];

test("[TC-PDCOORD-278] a session's row says the same number as the head of its pane", async ({ page }) => {
  await serve(page, notes());
  await page.setViewportSize({ width: 1440, height: 900 });
  const row = await open(page, "list", does("busy"), "en");
  await expect(row.locator("[data-pdmux-chat-unread]")).toHaveAttribute("data-pdmux-chat-unread", "3");
  await expect(row.locator("[data-pdmux-chat-count]")).toHaveText("3");
  const sheet = await open(page, "head", does("busy"), "en");
  await expect(sheet.locator("[data-pdmux-chat-count]")).toHaveText("3");
  await page.goto("/?part=pane&lang=en");
  await expect(page.locator("[data-pdmux-chat] [data-pdmux-chat-count]")).toHaveText("3");
});

for (const lang of ["en", "ko"] as const) {
  for (const dark of [false, true]) {
    const theme = dark ? "dark" : "light";
    test(`[TC-PDWEB-517] [TC-PDCOORD-271] a session that needs a person shows what I have not seen as any other does (${lang}, ${theme})`, async ({ page }) => {
      await serve(page, notes());
      await page.setViewportSize({ width: 1440, height: 900 });
      for (const [pane, more] of [["no pane", ""], ["a pane", "&pane"]] as const) {
        const row = await open(page, "list", does("waiting"), lang, dark, more);
        const mark = row.locator("[data-pdmux-chat-unread]");
        await expect(page.getByTestId("session-list-attention").locator("[data-pdmux-session='checkout-api']"), pane).toBeVisible();
        await expect(mark, pane).toHaveAttribute("data-pdmux-chat-unread", "3");
        expect(await contrast(mark.locator("[data-pdmux-chat-count]")), pane).toBeGreaterThanOrEqual(4.5);
        // Its name keeps room, and what it needs is still said under it.
        await expect(row.locator("[data-pdmux-session-meta]")).toContainText(WORDS[lang].needs);
        const [name, count] = [(await row.locator("[data-pdmux-session-name]").boundingBox())!, (await mark.boundingBox())!];
        expect(name.x + name.width).toBeLessThanOrEqual(count.x + 0.5);
        expect(count.x + count.width).toBeLessThanOrEqual((await row.boundingBox())!.x + (await row.boundingBox())!.width);
        await shot(page, `needs-notes-1440-${lang}-${theme}${more ? "-pane" : ""}`);
      }
    });

    test(`[TC-PDCOORD-211] a session with a text nobody sent does not read as working (${lang}, ${theme})`, async ({ page, browser }) => {
      await serve(page, []);
      await page.setViewportSize({ width: 1440, height: 900 });
      const row = await open(page, "list", does("draft"), lang, dark);
      await expect(row.locator("[data-pdmux-phase-word]")).toHaveText(WORDS[lang].done);
      await expect(row).toContainText("26");
      // Nothing turns there.
      await expect(row.locator(".lucide-loader-circle")).toHaveCount(0);
      await expect(row.locator(".lucide-pencil-line")).toBeVisible();
      await shot(page, `draft-1440-${lang}-${theme}`);
      await expect((await open(page, "list", does("busy"), lang, dark)).locator(".lucide-loader-circle")).toBeVisible();

      for (const [width, height] of [[390, 844], [320, 568]] as const) {
        const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
        const phone = await context.newPage();
        await serve(phone, notes());
        const line = await open(phone, "head", does("draft"), lang, dark);
        await expect(line.locator("[data-pdmux-phase]")).toHaveAttribute("data-pdmux-phase", "done");
        await shot(phone, `draft-${width}-${lang}-${theme}`);
        const asking = await open(phone, "head", does("waiting"), lang, dark);
        await expect(asking.locator("[data-pdmux-chat-unread]")).toHaveAttribute("data-pdmux-chat-unread", "3");
        await shot(phone, `needs-notes-${width}-${lang}-${theme}`);
        await context.close();
      }
    });
  }
}

for (const [width, height] of [[1024, 768], [820, 1180]] as const) {
  for (const state of ["busy", "waiting", "idle"]) {
    test(`[TC-PDWEB-532] on a tablet the actions of a session leave its marks in sight (${width}, ${state})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
      const page = await context.newPage();
      await serve(page, notes());
      const row = await open(page, "list", does(state), "ko", false, "&pane");
      const actions = (await row.locator("xpath=..").getByRole("button").last().boundingBox())!;
      expect(actions.width).toBeGreaterThanOrEqual(44);
      for (const mark of ["[data-pdmux-chat-unread]", "[data-pdmux-pane-number]"]) {
        const box = (await row.locator(mark).boundingBox())!;
        expect(box.x + box.width, mark).toBeLessThanOrEqual(actions.x + 0.5);
      }
      expect((await row.locator("[data-pdmux-session-name]").boundingBox())!.width).toBeGreaterThanOrEqual(40);
      await shot(page, `tablet-${width}-${state}`);
      await context.close();
    });
  }
}

test("[TC-PDWEB-513] on a touch screen every action in a session's menu is 44px high", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await serve(page, notes());
  const row = await open(page, "list", does("idle"), "ko", false, "&pane");
  await row.locator("xpath=..").getByRole("button").last().tap();
  const menu = page.getByTestId("session-menu");
  await expect(menu.getByTestId("session-menu-window")).toBeVisible();
  await page.waitForTimeout(250);
  for (const item of await menu.getByRole("menuitem").all()) expect(Math.round((await item.boundingBox())!.height), (await item.textContent())!).toBeGreaterThanOrEqual(44);
  await shot(page, "session-menu-820-ko-touch");
  await context.close();
});
