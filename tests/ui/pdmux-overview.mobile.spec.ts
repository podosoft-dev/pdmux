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
      { name: "ov-phone-wait", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: Math.floor(Date.now() / 1000) - 300 } },
    ],
  }),
];

test("[TC-PDWEB-063][TC-PDWEB-064] the dashboard fits a phone, and its tab bar still leads to the terminals", async ({ page }) => {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: FLEET }) : route.fallback()));
  await ready(page, "/");
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  const dashboard = page.getByTestId("overview-dashboard");
  await expect(dashboard).toBeVisible();
  await expect(page.getByTestId("overview-session-open")).toHaveText(["ov-phone-wait"]);

  const geometry = await page.evaluate(() => {
    const main = document.querySelector("[data-testid='overview-dashboard']") as HTMLElement;
    const tabs = document.querySelector("[data-pdmux-region='tabs']") as HTMLElement | null;
    const kpis = [...document.querySelectorAll("[data-testid^='overview-kpi-']:not([data-testid$='-value'])")].map((card) => card.getBoundingClientRect());
    const open = (document.querySelector("[data-testid='overview-session-open']") as HTMLElement).getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
      // The page scrolls in its own region and ends above the tab bar, not under it.
      mainBottom: main.getBoundingClientRect().bottom,
      tabsTop: tabs?.getBoundingClientRect().top ?? null,
      kpiColumns: new Set(kpis.map((card) => Math.round(card.left))).size,
      // Each label beside its icon on one line: "runs in the last 24 hours" used to wrap at 320.
      kpiLabelLines: [...document.querySelectorAll("[data-testid^='overview-kpi-'] [data-slot='card-description'] > :is(a, span)")].map((label) =>
        Math.round(label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight)),
      ),
      openHeight: open.height,
    };
  });
  expect(geometry.overflow).toBe(0);
  expect(geometry.mainOverflow).toBe(0);
  expect(geometry.tabsTop).not.toBeNull();
  expect(geometry.mainBottom).toBeLessThanOrEqual((geometry.tabsTop ?? 0) + 0.5);
  expect(geometry.kpiColumns).toBe(2);
  expect(geometry.kpiLabelLines).toEqual([1, 1, 1, 1]);
  expect(geometry.openHeight, "a session's name is a fingertip target").toBeGreaterThanOrEqual(44);

  // The terminal tab goes to the moved grid, on its terminal region.
  await page.getByTestId("shell-tab-terminal").click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
});
