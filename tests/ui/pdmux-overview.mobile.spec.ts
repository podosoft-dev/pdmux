import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockHost } from "../helpers/fleet";
import { mockApprovals } from "../helpers/attention";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { inAnyLanguage, text } from "../helpers/catalogue";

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

const GONE = mockHost("overview-phone-gone", { sortOrder: 1, online: false, connected: false, lastSeenAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });

/**
 * The phone's home (2026-12 redesign): the PC home's lists as rows — waiting for you (with an
 * approval's answers inline), working, done, idle (folded into one line), then the hosts section
 * with only the hosts that want looking at. Each row is a fingertip tall, the list scrolls above
 * the tab bar, and a row opens its session.
 */
test("[TC-PDWEB-063][TC-PDWEB-064][TC-PDWEB-110] a phone's home groups by state, fits, and leads to the terminals", async ({ page }) => {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [...FLEET, GONE] }) : route.fallback()));
  await mockWorkflowsSwitch(page, true);
  await mockApprovals(page, 1);
  await ready(page, "/");
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  const home = page.getByTestId("phone-home");
  await expect(home).toBeVisible();
  // The PC home's cards are not drawn on a phone.
  await expect(page.getByTestId("overview-dashboard")).toHaveCount(0);

  const groups = home.locator("[data-pdmux-home-group]");
  await expect(groups).toHaveCount(5);
  expect(await groups.evaluateAll((sections) => sections.map((section) => (section as HTMLElement).dataset.pdmuxHomeGroup))).toEqual(["needs", "working", "done", "idle", "hosts"]);
  await expect(home.locator("[data-pdmux-home-group='needs'] [data-pdmux-home-item]")).toHaveCount(2);
  await expect(home.locator("[data-pdmux-home-item='session']")).toContainText("ov-phone-wait");
  await expect(home.locator("[data-pdmux-home-group='working'] [data-pdmux-home-session]")).toHaveText([/ov-phone-busy/]);
  await expect(home.locator("[data-pdmux-home-group='done'] [data-pdmux-home-session]")).toHaveText([/ov-phone-done/]);
  // Idle sessions ask nothing: one line naming them all.
  await expect(home.locator("[data-pdmux-home-group='idle'] [data-pdmux-home-session]")).toHaveText([/^\s*ov-phone-(logs|shell), ov-phone-(logs|shell)\s*$/]);
  // The waiting count is the one the Home tab carries: the approval and the waiting session.
  await expect(page.getByTestId("overview-needs-count")).toHaveText(/^2/);
  await expect(page.getByTestId("shell-tab-count")).toHaveText(/^2(2 |$)/);
  // The gone host is in the hosts section only, saying what is wrong, with its one action.
  const gone = home.locator("[data-pdmux-home-host='overview-phone-gone']");
  await expect(gone).toHaveAttribute("data-pdmux-issue", "offline");
  await expect(gone).toContainText(inAnyLanguage((language) => text(language, "pdmux.pane.activity.hours", { n: 2 })));
  await expect(gone.getByTestId("home-host-link")).toHaveAttribute("href", `/hosts/${String(GONE.id)}`);
  await expect(home.locator("[data-pdmux-home-group='needs'] [data-pdmux-home-host]")).toHaveCount(0);

  // The approval's answers are on the row, a fingertip each.
  const answers = home.getByTestId("home-approval-option");
  await expect(answers).toHaveCount(1);

  // The header: the inbox (workflows on), the language and the account, 44px each, at the top right.
  const head = await page.getByTestId("phone-home-head").evaluate((header) =>
    [...header.querySelectorAll<HTMLElement>("button")].map((button) => {
      const box = button.getBoundingClientRect();
      return { id: button.dataset.testid ?? button.getAttribute("aria-label"), w: box.width, h: box.height, right: box.right };
    }),
  );
  expect(head.map((control) => control.id)).toEqual(["workflow-inbox", expect.any(String), "shell-user"]);
  for (const control of head) expect(Math.min(control.w, control.h), `${control.id} under 44px`).toBeGreaterThanOrEqual(44);
  expect(head.at(-1)!.right).toBeGreaterThan(320 - 12);
  await page.getByTestId("phone-home-head").getByTestId("shell-user").click();
  await expect(page.getByTestId("shell-user-settings")).toBeVisible();
  await expect(page.getByTestId("shell-user-signout")).toBeVisible();
  await page.keyboard.press("Escape");

  const geometry = await home.evaluate((main) => {
    const tabs = document.querySelector("[data-pdmux-region='tabs']") as HTMLElement | null;
    const rows = [...main.querySelectorAll<HTMLElement>("[data-pdmux-home-session], [data-pdmux-home-host], [data-pdmux-home-item] button, [data-pdmux-home-item] a")].map((row) => ({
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
  await home.locator("[data-pdmux-home-group='working'] [data-pdmux-home-session]").click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
  await page.getByTestId("shell-tab-home").click();
  await expect(page).toHaveURL((url) => url.pathname === "/");
  await page.getByTestId("shell-tab-terminal").click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
});
