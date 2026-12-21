import { devices, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, seedSoloPane, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { workerSessionSlot } from "../helpers/worker-session";

/**
 * A toast leaves the terminal's key row usable (issue #92). Toasts were lifted above the phone's
 * tab bar only, and the key row lies on that bar.
 *
 * Measured before (this project's Chromium, touch, a two-line toast of 73px): the toast took 37px of
 * the 53px row at 390x844 and 320x568 and the middle of all eight keys; 7 of 15 keys on a phone on
 * its side (844x390) and on a touch tablet with one terminal (820x1180).
 *
 * The toast is a real one: the output reader's request is refused and the page says so.
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;

let saved: SavedLayout | null = null;
test.beforeEach(async ({ page, request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }[];
  const host = hosts.find((row) => row.online && row.enabled) ?? hosts.find((row) => row.enabled);
  test.skip(!host, "no host to put a pane on");
  await seedSoloPane(request, saved, workerSessionSlot(host!, "toast-key-row"));
  await page.route("**/api/terminal/*/history", (route) =>
    route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL_ERROR", message: "refused", statusCode: 500, path: "", timestamp: "" } } }),
  );
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

/** Ask for the pane's output, which is refused, close the reader, and keep the toast up. */
async function raiseToast(page: Page): Promise<void> {
  // Before the session paints its first screen, xterm can still be in the normal buffer.
  // Opening the reader then uses local history and never asks the host.
  const rows = page.locator("[data-pdmux-pane]:not([hidden]) [data-pdmux-surface] .xterm-rows").first();
  await expect(rows).toHaveText(/\S/, { timeout: 20_000 });
  const button = page.locator("button[data-pdmux-history]");
  if (!(await button.isVisible())) await page.getByTestId("pane-actions").locator("button").last().click();
  const [history] = await Promise.all([
    page.waitForResponse("**/api/terminal/*/history"),
    page.locator("[data-pdmux-history]").last().click(),
  ]);
  expect(history.status()).toBe(500);
  await expect(page.locator("[data-sonner-toast]")).toBeVisible();
  await page.getByTestId("terminal-history-close").click();
  await expect(page.getByTestId("terminal-history")).toBeHidden();
  // A pointer resting on the toasts holds their timer. Told to the list rather than done with the
  // mouse, which would stay behind when the toast moves.
  await page.locator("[data-sonner-toaster]").dispatchEvent("mouseenter");
}

interface Screen {
  toast: { top: number; bottom: number; left: number; right: number };
  /** px the toast reaches into the key row (under 0: the gap between them); null without a row. */
  overKeys: number | null;
  overTabs: number | null;
  /** Keys and tabs whose middle a finger cannot reach. */
  covered: string[];
  keys: number;
  /** px of the terminal above the toast. */
  terminal: number | null;
  viewport: { width: number; height: number };
}

async function screen(page: Page): Promise<Screen> {
  return page.evaluate(() => {
    const box = (selector: string): DOMRect | null => {
      const found = [...document.querySelectorAll(selector)].find((node) => node.getClientRects().length > 0);
      return found?.getBoundingClientRect() ?? null;
    };
    const toast = box("[data-sonner-toast]")!;
    const row = box("[data-testid='terminal-keys']");
    const tabs = box("[data-testid='shell-tabs']");
    const body = box("[data-pdmux-pane]:not([hidden]) .pdmux-pane-body");
    const keys = [...document.querySelectorAll<HTMLElement>("[data-testid='terminal-keys'] .pdmux-key")].filter((key) => key.getClientRects().length > 0);
    const places = [...document.querySelectorAll<HTMLElement>("[data-testid='shell-tabs'] .pdmux-tab")].filter((tab) => tab.getClientRects().length > 0);
    const covered = [...keys, ...places].flatMap((control) => {
      const at = control.getBoundingClientRect();
      const hit = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
      return hit && control.contains(hit) ? [] : [control.dataset.testid ?? control.className];
    });
    return {
      toast: { top: toast.top, bottom: toast.bottom, left: toast.left, right: toast.right },
      overKeys: row && toast.bottom - row.top,
      overTabs: tabs && toast.bottom - tabs.top,
      covered,
      keys: keys.length,
      terminal: body && toast.top - body.top,
      viewport: { width: innerWidth, height: innerHeight },
    };
  });
}

/** The same, once the toast has stopped moving: it slides in, and slides to a new place. */
async function settled(page: Page): Promise<Screen> {
  let last = Number.NaN;
  await expect
    .poll(async () => {
      const { top } = (await screen(page)).toast;
      const still = Math.abs(top - last) < 0.5;
      last = top;
      return still;
    }, { message: "the toast keeps moving", intervals: [150] })
    .toBe(true);
  return screen(page);
}

test.describe("on a phone", () => {
  test.use({ ...iphone, locale: "ko-KR" });

  for (const [width, height] of [[390, 844], [320, 568], [844, 390]] as const) {
    test(`[TC-PDWEB-490] a toast covers no key and no tab at ${width}x${height}, and a key answers a tap`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await ready(page, "/terminals");
      const row = page.getByTestId("terminal-keys");
      await expect(row).toBeVisible();
      await raiseToast(page);
      const now = await settled(page);
      await page.screenshot({ path: test.info().outputPath(`toast-${width}x${height}.png`) });
      expect(now.keys, "the keys on the row").toBeGreaterThanOrEqual(8);
      expect(now.covered, "controls under the toast").toEqual([]);
      expect(now.overKeys, "px of the key row under the toast").toBeLessThanOrEqual(0);
      expect(now.overTabs, "px of the tab bar under the toast").toBeLessThanOrEqual(0);
      // The page button is the last cell, under the toast on every one of these sizes before.
      const before = await row.getAttribute("data-pdmux-keyset");
      const turn = (await page.getByTestId("terminal-keys-cycle").boundingBox())!;
      await page.touchscreen.tap(turn.x + turn.width / 2, turn.y + turn.height / 2);
      await expect(row).not.toHaveAttribute("data-pdmux-keyset", before!);
      await expect(page.locator("[data-sonner-toast]"), "the toast was up while the key was tapped").toBeVisible();
    });
  }

  test("[TC-PDWEB-491] at 320x568 the terminal still shows above a two-line toast", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await ready(page, "/terminals");
    await expect(page.getByTestId("terminal-keys")).toBeVisible();
    await raiseToast(page);
    const now = await settled(page);
    expect(now.toast.bottom - now.toast.top, "the toast has two lines").toBeGreaterThanOrEqual(70);
    expect(now.overKeys, "the toast is above the key row").toBeLessThanOrEqual(0);
    expect(now.terminal, "px of terminal above the toast").toBeGreaterThanOrEqual(200);
    expect(now.toast.left).toBeGreaterThanOrEqual(0);
    expect(now.toast.right).toBeLessThanOrEqual(320);
  });

  test("[TC-PDWEB-495] the toast comes down to the tab bar when the row goes, and goes up with it", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, "/terminals");
    await expect(page.getByTestId("terminal-keys")).toBeVisible();
    await raiseToast(page);
    const gap = (now: Screen): number => -(now.keys > 0 ? now.overKeys! : now.overTabs!);
    expect(gap(await settled(page)), "above the key row").toBeCloseTo(16, 0);

    await page.getByTestId("phone-toggle-git").click();
    await expect(page.getByTestId("terminal-keys")).toHaveCount(0);
    await expect.poll(async () => gap(await screen(page)), { message: "above the tab bar in the Git view" }).toBeCloseTo(16, 0);

    await page.getByTestId("phone-toggle-git").click();
    await expect(page.getByTestId("terminal-keys")).toBeVisible();
    await expect.poll(async () => gap(await screen(page)), { message: "above the key row again" }).toBeCloseTo(16, 0);

    // Another page altogether: the terminals' page is gone and its row with it.
    await page.getByTestId("shell-tab-hosts").click();
    await expect(page).toHaveURL(/\/hosts$/);
    await expect(page.getByTestId("terminal-keys")).toHaveCount(0);
    await expect.poll(async () => gap(await screen(page)), { message: "above the tab bar on another page" }).toBeCloseTo(16, 0);
  });

  for (const [width, height, seen] of [[390, 844, 508], [320, 568, 315]] as const) {
    test(`[TC-PDWEB-498] with the keyboard open at ${width}x${height} a toast is in the part of the screen that shows`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await ready(page, "/terminals");
      await expect(page.getByTestId("terminal-keys")).toBeVisible();
      await raiseToast(page);
      const closed = await settled(page);
      // A phone's keyboard shrinks the visual viewport and leaves the layout viewport, which is what
      // a fixed toast is placed in. Real phones are checked by a person.
      const keyboard = (visible: number | null): Promise<void> =>
        page.evaluate((value) => {
          const viewport = window.visualViewport!;
          if (value === null) Reflect.deleteProperty(viewport, "height");
          else Object.defineProperty(viewport, "height", { configurable: true, get: () => value });
          viewport.dispatchEvent(new Event("resize"));
        }, visible);
      await keyboard(seen);
      await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-keyboard", "open");
      await expect.poll(async () => (await screen(page)).toast.bottom, { message: "the toast's bottom edge" }).toBeLessThanOrEqual(seen);
      const open = await settled(page);
      await page.screenshot({ path: test.info().outputPath(`toast-keyboard-${width}x${height}.png`) });
      expect(open.toast.top, "the toast's top edge").toBeGreaterThanOrEqual(0);
      expect(open.overKeys, "px of the key row under the toast").toBeLessThanOrEqual(0);
      expect(open.covered, "keys under the toast").toEqual([]);
      await keyboard(null);
      await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-keyboard", "closed");
      await expect.poll(async () => Math.abs((await screen(page)).toast.bottom - closed.toast.bottom), { message: "back in its place" }).toBeLessThan(1);
    });
  }
});

test.describe("on a tablet", () => {
  test.describe("with a finger", () => {
    test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: false });
    test("[TC-PDWEB-496] a toast covers no key of the one terminal on a touch tablet", async ({ page }) => {
      await ready(page, "/terminals");
      await oneTerminal(page);
      await expect(page.getByTestId("terminal-keys")).toBeVisible();
      await raiseToast(page);
      const now = await settled(page);
      await page.screenshot({ path: test.info().outputPath("toast-820x1180-touch.png") });
      expect(now.keys).toBeGreaterThanOrEqual(8);
      expect(now.covered, "keys under the toast").toEqual([]);
      expect(now.overKeys, "px of the key row under the toast").toBeLessThanOrEqual(0);
    });
  });

  test.describe("with a mouse", () => {
    test.use({ viewport: { width: 820, height: 1180 }, hasTouch: false, isMobile: false });
    test("[TC-PDWEB-496] with a mouse there is no row and a toast stays 24px from the bottom", async ({ page }) => {
      await ready(page, "/terminals");
      await oneTerminal(page);
      await raiseToast(page);
      const now = await settled(page);
      await page.screenshot({ path: test.info().outputPath("toast-820x1180-mouse.png") });
      expect(now.keys).toBe(0);
      expect(now.viewport.height - now.toast.bottom).toBeCloseTo(24, 0);
    });
  });
});

/** One terminal on screen, through the toolbar (the saved layout is a split). */
async function oneTerminal(page: Page): Promise<void> {
  const button = page.getByTestId("mode-tab");
  if (await button.isVisible()) await button.click();
  else {
    await page.getByTestId("mode-menu").click();
    await page.getByTestId("mode-menu-tab").click();
  }
  await expect(page.locator("[data-pdmux-grid]")).toHaveAttribute("data-pdmux-mode", "tab");
}
