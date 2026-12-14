import { devices, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";

/**
 * One size per terminal session (2026-12-14), with two real viewers: this worker's session open on
 * a desktop and on a phone at once, against a real agent. A terminal has one size. Typing makes a
 * viewer the size owner and "fit to this screen" does too; looking at a pane (focus, a reload, a tab
 * coming back) never does. Every viewer is told the real size and whether it owns it, and the one
 * that does not is offered the control.
 *
 * Each page's relay socket is passed through and the host's `size` frames are recorded, so the
 * owner is read from what the host said, not from what a pane guessed. Typing to read the size
 * (`stty size`) would itself move it, so nothing here types except where typing is the act tested.
 */
interface HostRow { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }
type Size = { cols: number; rows: number; owner: boolean };

const SLOT = "size-owner";
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;

/** Pass the relay through and keep every `size` frame the host sends this page. */
async function watchSizes(page: Page): Promise<Size[]> {
  const sizes: Size[] = [];
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      socket.send(message);
      const frame = JSON.parse(String(message)) as { type?: string } & Partial<Size>;
      if (frame.type === "size") sizes.push({ cols: frame.cols!, rows: frame.rows!, owner: frame.owner! });
    });
  });
  return sizes;
}

async function phone(browser: Browser, e2eState: string): Promise<{ context: BrowserContext; page: Page; sizes: Size[] }> {
  const context = await browser.newContext({ ...iphone, storageState: e2eState, locale: "en-US" });
  const page = await context.newPage();
  const sizes = await watchSizes(page);
  await ready(page, "/terminals");
  return { context, page, sizes };
}

/** Type into the desktop pane: a person using this screen. */
async function typeOnDesktop(page: Page, text: string): Promise<void> {
  await page.locator(`[data-pdmux-pane="${SLOT}"] [data-pdmux-surface] .xterm-rows`).click();
  await page.keyboard.type(text);
}

let saved: SavedLayout | null = null;
let host: HostRow | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  host = hosts.find((row) => row.online && row.enabled && row.terminal?.nativeSessions) ?? null;
  test.skip(!host, "no online host with native sessions: the size owner is the session engine's");
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null } });
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

test("[TC-PDTERM-205] typing makes a viewer the owner, the other is offered its own size, and the press takes it", async ({ page, request, browser, e2eState }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ensureWorkerSession(page, request, host!);
  const desktopSizes = await watchSizes(page);
  await ready(page, "/terminals");
  const mobile = await phone(browser, e2eState);
  try {
    // The desktop types: it owns the size, and the phone is told it does not.
    await typeOnDesktop(page, " ");
    await expect.poll(() => desktopSizes.at(-1)?.owner, { message: "the desktop owns the size after typing" }).toBe(true);
    const desktopBox = desktopSizes.at(-1)!;
    await expect.poll(() => mobile.sizes.at(-1), { message: "the phone hears the desktop's size" }).toEqual({ ...desktopBox, owner: false });
    await expect(mobile.page.getByTestId("phone-size-take")).toBeVisible();
    await expect(page.locator(`[data-pdmux-pane="${SLOT}"] [data-pdmux-size-take]`), "no control for the owner").toHaveCount(0);

    // The phone presses "fit to this screen": the size is the phone's, and the desktop is offered its own.
    await mobile.page.getByTestId("phone-size-take").click();
    await expect.poll(() => mobile.sizes.at(-1)?.owner, { message: "the phone owns the size after the press" }).toBe(true);
    const phoneBox = mobile.sizes.at(-1)!;
    expect(phoneBox.cols, "the phone's box is narrower than the desktop's").toBeLessThan(desktopBox.cols);
    await expect.poll(() => desktopSizes.at(-1), { message: "the desktop hears the phone's size" }).toEqual({ ...phoneBox, owner: false });
    await expect(mobile.page.getByTestId("phone-size-take")).toHaveCount(0);
    const control = page.locator(`[data-pdmux-pane="${SLOT}"] [data-pdmux-size-take]`);
    await expect(control).toBeVisible();
    await expect(control).toHaveAttribute("aria-label", new RegExp(`${phoneBox.cols}×${phoneBox.rows}`));

    // The desktop's own press takes it back.
    await control.click();
    await expect.poll(() => desktopSizes.at(-1), { message: "the desktop owns its own box again" }).toEqual({ ...desktopBox, owner: true });
    await expect(mobile.page.getByTestId("phone-size-take")).toBeVisible();
  } finally {
    await mobile.context.close();
  }
});

test("[TC-PDTERM-206] focus, a reattach and a tab coming back never move the size", async ({ page, request, browser, e2eState }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ensureWorkerSession(page, request, host!);
  const desktopSizes = await watchSizes(page);
  await ready(page, "/terminals");
  await typeOnDesktop(page, " ");
  await expect.poll(() => desktopSizes.at(-1)?.owner, { message: "the desktop owns the size after typing" }).toBe(true);
  const owned = desktopSizes.at(-1)!;

  const mobile = await phone(browser, e2eState);
  try {
    await expect(mobile.page.getByTestId("phone-size-take")).toBeVisible({ timeout: 20_000 });
    // Looking at the session from the phone: a tap on the terminal (focus), a reload (a reattach),
    // another tab and back (the pane hidden and shown). None of it is a person taking the size.
    await mobile.page.locator("[data-pdmux-pane]:not([hidden]) .pdmux-pane-body").tap();
    await mobile.page.reload();
    await expect(mobile.page.getByTestId("phone-size-take")).toBeVisible({ timeout: 20_000 });
    await mobile.page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    // The desktop's window coming back. (Not a reload of the owner's page: the owner leaving is the
    // agent's grace rule, and the phone alone for that moment may take the size by design.)
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(`[data-pdmux-pane="${SLOT}"] [data-pdmux-surface]`).focus();
    // The host answers a change at once; two seconds of nothing is the answer that nothing moved.
    await page.waitForTimeout(2_000);
    expect(desktopSizes.at(-1), "the desktop still owns its box").toEqual(owned);
    expect(mobile.sizes.at(-1), "the phone still sees the desktop's box").toEqual({ ...owned, owner: false });
    expect(mobile.sizes.every((size) => !size.owner), "the phone never owned the size").toBe(true);
  } finally {
    await mobile.context.close();
  }
});
