import { readFileSync } from "node:fs";
import { join } from "node:path";
import { devices, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockAppearance } from "../helpers/appearance";

/**
 * The phone's servers tab shows the same column as the desktop: the product, the primary menu,
 * the hosts and the signed-in person — and the four bottom tabs stay on screen and tappable
 * under it (2026-12-10 redesign). Measured on `/` with a real mobile UA, touch and coarse
 * pointer, not on a narrowed desktop window (`ui-changes.md`).
 *
 * The UA, touch and coarse pointer are the iPhone's; the engine stays this project's (Chromium).
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

const TABS = ["hosts", "terminal", "git", "files"] as const;

/** The Korean menu words, from the catalogue the app renders them from. */
const ko = (JSON.parse(readFileSync(join(__dirname, "../../apps/web/src/lib/i18n/catalogs/app/ko.json"), "utf8")) as { shellNav: { label: string; dashboard: string; terminals: string; workflows: string; sessions: string; hosts: string; settings: string } }).shellNav;

/** The four tabs: on screen, a fingertip wide and tall, and each the element a tap at its centre reaches. */
async function expectTabsClear(page: Page): Promise<{ top: number }> {
  const tabs = await page.evaluate((ids) => ids.map((id) => {
    const element = document.querySelector(`[data-testid="shell-tab-${id}"]`);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { y: box.y, width: box.width, height: box.height, bottom: box.bottom, clear: hit !== null && element.contains(hit), viewport: innerHeight };
  }), [...TABS]);
  for (const tab of tabs) {
    expect(tab).not.toBeNull();
    expect(tab!.width).toBeGreaterThanOrEqual(70);
    expect(tab!.height).toBeGreaterThanOrEqual(44);
    expect(tab!.bottom).toBeLessThanOrEqual(tab!.viewport + 1);
    expect(tab!.clear).toBe(true);
  }
  return { top: Math.min(...tabs.map((tab) => tab!.y)) };
}

async function hostsTab(page: Page, baseURL: string | undefined): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
  // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
  await mockAppearance(page, null);
  await ready(page, "/terminals");
  await page.getByTestId("shell-tab-hosts").tap();
  await expect(page.getByTestId("shell-nav")).toBeVisible();
}

test("[TC-PDWEB-060] on a phone the servers tab shows the primary menu, and Workflows leads to the list", async ({ page, baseURL }) => {
  await hostsTab(page, baseURL);
  const nav = page.getByRole("navigation", { name: ko.label });
  await expect(nav).toBeVisible();
  for (const word of [ko.dashboard, ko.terminals, ko.workflows, ko.sessions, ko.hosts, ko.settings]) {
    const entry = nav.getByText(word, { exact: true });
    await expect(entry).toBeVisible();
  }
  // The servers tab is a view of the terminal page, so that is the entry marked current.
  await expect(page.getByTestId("shell-nav-terminals")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("shell-nav-workflows").tap();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page.getByTestId("workflows-title")).toBeVisible();
  await expectTabsClear(page);
});

test("[TC-PDWEB-062] at 320 the column's menu, hosts and user row fit above the four tabs", async ({ page, baseURL }) => {
  await hostsTab(page, baseURL);
  const { top } = await expectTabsClear(page);
  await page.screenshot({ path: test.info().outputPath("phone-top.png") });

  const measure = (): Promise<{ sidebar: DOMRect; head: DOMRect; nav: DOMRect; foot: DOMRect; user: DOMRect; label: DOMRect; last: DOMRect; entries: { height: number; right: number }[]; overflowX: number; userHit: boolean }> =>
    page.evaluate(() => {
      const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect;
      const sidebar = document.querySelector("[data-pdmux-sidebar]") as HTMLElement;
      const rows = [...sidebar.querySelectorAll("[data-pdmux-host]")];
      const user = document.querySelector("[data-testid='shell-sidebar-user']")!.getBoundingClientRect();
      const hit = document.elementFromPoint(user.x + user.width / 2, user.y + user.height / 2);
      return {
        sidebar: sidebar.getBoundingClientRect().toJSON() as DOMRect,
        head: box("[data-testid='shell-sidebar-head']"),
        nav: box("[data-testid='shell-nav']"),
        foot: box("[data-pdmux-sidebar-foot]"),
        user: user.toJSON() as DOMRect,
        label: box("[data-testid='shell-hosts-label']"),
        last: rows.at(-1)!.getBoundingClientRect().toJSON() as DOMRect,
        entries: [...document.querySelectorAll("[data-testid='shell-nav'] li > *")].map((node) => {
          const rect = node.getBoundingClientRect();
          return { height: rect.height, right: rect.right };
        }),
        // The content region scrolls on its own, so a row that runs past the column's edge
        // shows up there and not on the column: shadcn's `after:-inset-2` hit extension on a
        // 44px action did, by 4px.
        overflowX: Math.max(sidebar.scrollWidth - sidebar.clientWidth, ...[...sidebar.querySelectorAll<HTMLElement>("[data-sidebar='content']")].map((content) => content.scrollWidth - content.clientWidth)),
        userHit: Boolean(hit && document.querySelector("[data-testid='shell-sidebar-user']")!.contains(hit)),
      };
    });

  const before = await measure();
  // The column ends above the tabs, and nothing in it runs off its right edge.
  expect(before.sidebar.bottom).toBeLessThanOrEqual(top + 0.5);
  expect(before.overflowX, "the column scrolls sideways").toBeLessThanOrEqual(0);
  expect(before.entries.length).toBeGreaterThanOrEqual(4);
  for (const entry of before.entries) {
    expect(entry.height, "a menu entry is shorter than a fingertip row").toBeGreaterThanOrEqual(40);
    expect(entry.right).toBeLessThanOrEqual(before.sidebar.right + 0.5);
  }
  // The user row is pinned above the tabs, whole, and is what a tap there reaches.
  expect(before.foot.bottom).toBeLessThanOrEqual(top + 0.5);
  expect(Math.abs(before.foot.bottom - before.sidebar.bottom)).toBeLessThanOrEqual(1);
  expect(before.user.right).toBeLessThanOrEqual(before.sidebar.right + 0.5);
  expect(before.userHit, "the rows under the footer cover the user row").toBe(true);
  // Menu, then the hosts label, then the first row: in that order, none on top of another.
  expect(before.nav.bottom).toBeLessThanOrEqual(before.label.y + 0.5);
  expect(before.head.bottom).toBeLessThanOrEqual(before.foot.y);

  // Scrolled to the end: the last row is reachable above the footer.
  await page.locator("[data-pdmux-sidebar] [data-sidebar='content']").evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
  await page.waitForTimeout(150);
  await page.screenshot({ path: test.info().outputPath("phone-end.png") });
  const end = await measure();
  expect(end.last.bottom, "the footer covers the last row").toBeLessThanOrEqual(end.foot.y + 0.5);
  expect(end.userHit).toBe(true);
  await expectTabsClear(page);
});
