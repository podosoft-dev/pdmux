import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockHost } from "../helpers/fleet";

/** The overview dashboard and the moved grid on a phone: mobile UA, touch, coarse pointer. */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

const FLEET = [
  mockHost("overview-phone", {
    latestAgentVersion: "1.4.0",
    agentVersionState: "current",
    sessions: [
      { name: "ov-phone-busy", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b2", attached: 0, windows: 1, activity: { state: "busy", source: "hook", profile: "codex", since: Math.floor(Date.now() / 1000) - 720 } },
      { name: "ov-phone-done", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b3", attached: 0, windows: 1, activity: { state: "idle", source: "hook", profile: "claude", since: Math.floor(Date.now() / 1000) - 300 } },
      { name: "ov-phone-shell", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b4", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
      { name: "ov-phone-logs", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b5", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
      { name: "ov-phone-wait", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: Math.floor(Date.now() / 1000) - 300 } },
    ],
  }),
];

/**
 * The phone's home is one list grouped by where things stand (2026-12 redesign, B): needs you,
 * working, done, idle (folded into one line), then one line for the hosts. Each row is a
 * fingertip tall, the list scrolls above the tab bar, and a row opens its session.
 */
test("[TC-PDWEB-063][TC-PDWEB-064][TC-PDUI-269] a phone's home groups by state, fits, and leads to the terminals", async ({ page }) => {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: FLEET }) : route.fallback()));
  await ready(page, "/");
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  const home = page.getByTestId("phone-home");
  await expect(home).toBeVisible();
  // The desktop overview's cards are not drawn on a phone.
  await expect(page.getByTestId("overview-dashboard")).toHaveCount(0);

  const groups = home.locator("[data-pdmux-phone-group]");
  await expect(groups).toHaveCount(4);
  expect(await groups.evaluateAll((sections) => sections.map((section) => (section as HTMLElement).dataset.pdmuxPhoneGroup))).toEqual(["needs", "working", "done", "idle"]);
  await expect(home.locator("[data-pdmux-phone-group='needs'] [data-pdmux-phone-row]")).toHaveText([/ov-phone-wait/]);
  await expect(home.locator("[data-pdmux-phone-group='working'] [data-pdmux-phone-row]")).toHaveText([/ov-phone-busy/]);
  await expect(home.locator("[data-pdmux-phone-group='done'] [data-pdmux-phone-row]")).toHaveText([/ov-phone-done/]);
  // Idle sessions ask nothing: one line naming them all.
  await expect(home.locator("[data-pdmux-phone-group='idle'] [data-pdmux-phone-row]")).toHaveText([/^\s*ov-phone-(logs|shell), ov-phone-(logs|shell)\s*$/]);
  // The group's count is the one the Home tab carries for what needs a person.
  await expect(home.locator("[data-pdmux-phone-group-label='needs']")).toContainText("1");
  // The badge carries its number and, for a screen reader, the words: "1" then "1 waiting for you".
  await expect(page.getByTestId("shell-tab-count")).toHaveText(/^1(1 |$)/);
  await expect(home.getByTestId("phone-home-hosts")).toContainText("1");

  const geometry = await home.evaluate((main) => {
    const tabs = document.querySelector("[data-pdmux-region='tabs']") as HTMLElement | null;
    const rows = [...main.querySelectorAll<HTMLElement>("[data-pdmux-phone-row]")].map((row) => ({
      height: row.getBoundingClientRect().height,
      cut: [...row.querySelectorAll<HTMLElement>(".truncate")].some((text) => text.scrollWidth > text.clientWidth + 1),
    }));
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
      mainBottom: main.getBoundingClientRect().bottom,
      tabsTop: tabs?.getBoundingClientRect().top ?? null,
      heights: rows.map((row) => row.height),
      cut: rows.filter((row) => row.cut).length,
    };
  });
  expect(geometry.overflow).toBe(0);
  expect(geometry.mainOverflow).toBe(0);
  expect(geometry.tabsTop).not.toBeNull();
  expect(geometry.mainBottom).toBeLessThanOrEqual((geometry.tabsTop ?? 0) + 0.5);
  expect(Math.min(...geometry.heights), "a row is a fingertip target").toBeGreaterThanOrEqual(44);
  expect(geometry.cut, "a row's words are cut at 320").toBe(0);

  // A row opens its session on the terminal tab; the tab bar leads there too.
  await home.locator("[data-pdmux-phone-group='working'] [data-pdmux-phone-row]").click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
  await page.getByTestId("shell-tab-home").click();
  await expect(page).toHaveURL((url) => url.pathname === "/");
  await page.getByTestId("shell-tab-terminal").click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
});
