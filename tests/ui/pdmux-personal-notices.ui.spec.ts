import { expect, test, type Page } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockHost, type MockHost } from "../helpers/fleet";
import { mockAppearance } from "../helpers/appearance";

/**
 * Personal notices in a browser (docs/NOTIFICATIONS.md): the settings tab, and the presenter
 * taking a feed item to the browser's `Notification` and a click to the session.
 *
 * The browser's `Notification` is replaced by a recorder: a headless browser cannot show one,
 * and a spec must not ask the person's browser for a permission.
 *
 * ⚠ THE FEED IS MOCKED HERE. The worktree's web runs against the dev stack's API, which is the
 * main branch's and has no `/notifications`. The item below has the shape the API's route test
 * (`[TC-PDNOTIFY-013]`) returns; the stream sends the same `notifications.changed` the API's stream
 * test (`[TC-PDNOTIFY-018]`) asserts. The fleet is mocked too: nothing is saved for a host that is not
 * this account's.
 */

const SESSION_ID = "00000000-0000-4000-8000-0000000000d1";
const BUILD = mockHost("notice-build", {
  sessions: [{ name: "nb-claude", backend: "native", sessionId: SESSION_ID, attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: Math.floor(Date.now() / 1000) - 30 } }],
});

type Shown = { title: string; body: string; tag: string };

/** Replaces `window.Notification` with a recorder; `permission` is its starting state. */
async function recordNotifications(page: Page, permission: "default" | "granted" | "denied"): Promise<void> {
  await page.addInitScript((initial) => {
    const shown: (Shown & { notice: { onclick: (() => void) | null } })[] = [];
    // A browser keeps a site's permission across loads; so does the recorder, for this tab.
    let state = sessionStorage.getItem("e2e-notification-permission") ?? initial;
    class Recorder {
      static get permission(): string { return state; }
      static async requestPermission(): Promise<string> {
        if (state === "default") state = "granted";
        sessionStorage.setItem("e2e-notification-permission", state);
        return state;
      }
      onclick: (() => void) | null = null;
      constructor(title: string, options: { body?: string; tag?: string } = {}) {
        shown.push({ title, body: options.body ?? "", tag: options.tag ?? "", notice: this });
      }
      close(): void {}
    }
    Object.defineProperty(window, "Notification", { value: Recorder, configurable: true });
    Object.defineProperty(window, "__notices", { value: shown });
  }, permission);
}

async function shown(page: Page): Promise<Shown[]> {
  return page.evaluate(() =>
    ((window as unknown as { __notices: Shown[] }).__notices).map(({ title, body, tag }) => ({ title, body, tag })),
  );
}

/** The feed: the first read learns the cursor, the next returns `items` once. */
async function feed(page: Page, items: unknown[]): Promise<string[]> {
  const asked: string[] = [];
  let given = false;
  await page.route("**/api/notifications**", (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    asked.push(after ?? "");
    if (!after) return route.fulfill({ json: { items: [], cursor: "e.1" } });
    if (given) return route.fulfill({ json: { items: [], cursor: "e.2" } });
    given = true;
    return route.fulfill({ json: { items, cursor: "e.2" } });
  });
  // Each connection says ready and then that the feed grew, and ends; the client reconnects.
  await page.route("**/api/fleet/events", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: `retry: 500\ndata: {"type":"ready"}\n\ndata: {"type":"notifications.changed"}\n\n`,
    }),
  );
  return asked;
}

async function withFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [BUILD] satisfies MockHost[] }) : route.fallback()));
  await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
}

async function openTab(page: Page, path = "/"): Promise<void> {
  await ready(page, `${path}?preferences=notifications`);
  await expect(page.getByTestId("notification-settings")).toBeVisible();
}

async function stored(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("pdmux.notifications."));
    return key ? JSON.parse(localStorage.getItem(key) ?? "null") : null;
  });
}

test.describe("personal notices in a browser", () => {
  test.beforeEach(async ({ page }) => {
    await mockAppearance(page, null);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("[TC-PDNOTIFY-024] the settings tab: off until turned on, that click asks, switches stay on this device", async ({ page }) => {
    await recordNotifications(page, "default");
    await openTab(page);
    const device = page.getByTestId("notice-device");
    await expect(device).toHaveAttribute("aria-checked", "false");
    // Not asked yet says nothing until the person turns it on; off, the rows and the test wait.
    await expect(page.getByTestId("notice-permission")).toHaveCount(0);
    await expect(page.getByTestId("notice-kind-waiting")).toBeDisabled();
    await expect(page.getByTestId("notice-kind-waiting")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("notice-test")).toBeDisabled();
    // Immediate tab: no Save, no Cancel.
    await expect(page.getByTestId("settings-footer")).toHaveAttribute("data-pdmux-settings-footer", "immediate");
    await expect(page.getByTestId("settings-save")).toHaveCount(0);

    await device.click();
    await expect(page.getByTestId("notice-permission")).toHaveAttribute("data-permission", "granted");
    await expect(device).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("notice-bell")).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("notice-kind-finished").click();
    await expect.poll(() => stored(page)).toEqual({ enabled: true, kinds: { waiting: true, finished: false, approval: true, program: true, note: true }, bell: false });

    // Kept: a reload reads the same switches.
    await openTab(page);
    await expect(page.getByTestId("notice-device")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("notice-kind-finished")).toHaveAttribute("aria-checked", "false");

    // The test button shows one notification; it is not a filled button.
    const test = page.getByTestId("notice-test");
    await expect(test).not.toHaveClass(/bg-primary/);
    await test.click();
    await expect.poll(async () => (await shown(page)).length).toBe(1);
    expect((await shown(page))[0]?.tag).toMatch(/^test-/);
  });

  test("[TC-PDNOTIFY-025] a blocked browser is a quiet line while off, and a warning with what to do once notifications are wanted", async ({ page }) => {
    await recordNotifications(page, "denied");
    await openTab(page);
    const permission = page.getByTestId("notice-permission");
    await expect(permission).toHaveAttribute("data-permission", "denied");
    await expect(permission).toHaveAttribute("data-urgent", "false");
    await expect(permission.getByRole("alert")).toHaveCount(0);
    await expect(page.getByTestId("notice-device")).toBeDisabled();
    await expect(page.getByTestId("notice-device")).toHaveAttribute("aria-checked", "false");

    // This device's switch was left on, and the browser has since blocked the site.
    await page.evaluate(async () => {
      const session = (await (await fetch("/api/auth/get-session")).json()) as { user: { id: string } };
      localStorage.setItem(`pdmux.notifications.${session.user.id}`, JSON.stringify({ enabled: true, kinds: { waiting: true, finished: true, approval: true, program: true }, bell: false }));
    });
    await openTab(page);
    await expect(permission).toHaveAttribute("data-urgent", "true");
    await expect(permission.getByRole("alert")).toBeVisible();
  });

  test("[TC-PDNOTIFY-026] a feed item becomes a notification with its title, body and id; a click opens its session", async ({ page }) => {
    await recordNotifications(page, "granted");
    await withFleet(page);
    // Turn this device on, then let the shell read the feed.
    await openTab(page);
    await page.getByTestId("notice-device").click();
    await expect(page.getByTestId("notice-device")).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");

    const item = {
      id: "e2e-notice-1", kind: "session.waiting", at: new Date().toISOString(), hostId: String(BUILD.id), hostName: "notice-build",
      session: { key: SESSION_ID, name: "nb-claude", program: "claude" }, url: "/terminals",
      text: { en: { title: "nb-claude on notice-build is waiting for you", body: "Claude Code asked a question." }, ko: { title: "nb-claude (ko)", body: "(ko)" } },
    };
    const asked = await feed(page, [item]);
    await ready(page, "/");
    await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([
      { title: "nb-claude on notice-build is waiting for you", body: "Claude Code asked a question.", tag: "e2e-notice-1" },
    ]);
    expect(asked[0]).toBe("");
    expect(asked).toContain("e.1");

    // The page is in front but home shows no pane of it, so it was shown. Click: the session opens.
    await page.evaluate(() => (window as unknown as { __notices: { notice: { onclick: (() => void) | null } }[] }).__notices[0]?.notice.onclick?.());
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "nb-claude" })).toHaveCount(1);
    // Shown once: later reads return nothing new.
    await page.waitForTimeout(1500);
    expect(await shown(page)).toHaveLength(1);
  });

  test("[TC-PDNOTIFY-031] the desktop app's icon carries the rail's attention number", async ({ page }) => {
    await withFleet(page);
    await page.addInitScript(() => {
      const badges: number[] = [];
      Object.defineProperty(window, "__badges", { value: badges });
      Object.defineProperty(window, "pdmuxDesktop", {
        value: { notifications: {
          show: async () => "shown",
          status: async () => ({ supported: true }),
          badge: async (count: number) => { badges.push(count); return true; },
          onOpen: () => () => {},
        } },
      });
    });
    await ready(page, "/");
    const rail = page.getByTestId("shell-nav-count").first();
    await expect(rail).toBeVisible();
    const shownOnRail = Number(await rail.getAttribute("data-attention-count"));
    expect(shownOnRail).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __badges: number[] }).__badges.at(-1))).toBe(shownOnRail);
  });
});
