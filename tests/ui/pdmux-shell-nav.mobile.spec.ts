import { devices, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockAppearance } from "../helpers/appearance";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";

/**
 * The phone's bottom tabs hold the places (2026-12 redesign): home, terminals, workflows when on,
 * and hosts, which is the `/hosts` page (a phone has no host column). They stay on screen and
 * tappable. Measured with a real mobile UA, touch and coarse pointer, not on a narrowed desktop
 * window (`ui-changes.md`).
 *
 * The UA, touch and coarse pointer are the iPhone's; the engine stays this project's (Chromium).
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

/** The bottom tabs (2026-12 redesign): Workflows only when the server has them switched on. */
async function tabIds(page: Page): Promise<string[]> {
  return page.locator("[data-testid='shell-tabs'] [data-testid^='shell-tab-']:not([data-testid='shell-tab-count'])").evaluateAll((tabs) => tabs.map((tab) => (tab as HTMLElement).dataset.testid!.slice("shell-tab-".length)));
}


/** The tabs: on screen, a fingertip wide and tall, and each the element a tap at its centre reaches. */
async function expectTabsClear(page: Page): Promise<{ top: number }> {
  const tabs = await page.evaluate((ids) => ids.map((id) => {
    const element = document.querySelector(`[data-testid="shell-tab-${id}"]`);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { y: box.y, width: box.width, height: box.height, bottom: box.bottom, clear: hit !== null && element.contains(hit), viewport: innerHeight };
  }), await tabIds(page));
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
  await expect(page).toHaveURL((url) => url.pathname === "/hosts");
  await expect(page.getByTestId("hosts-panel")).toBeVisible();
}

for (const on of [false, true]) {
  test(`[TC-PDWEB-060] on a phone the tab bar holds the places (workflows ${on ? "on" : "off"}), and the Hosts tab is the hosts`, async ({ page, baseURL }) => {
    await mockWorkflowsSwitch(page, on);
    await hostsTab(page, baseURL);
    // Home, Terminals, Workflows (only when on) and Hosts; no menu of places under them.
    expect(await tabIds(page)).toEqual(on ? ["home", "terminal", "workflows", "hosts"] : ["home", "terminal", "hosts"]);
    await expect(page.getByTestId("shell-nav")).toHaveCount(0);
    await expect(page.getByTestId("shell-tab-hosts")).toHaveAttribute("aria-current", "page");
    await expectTabsClear(page);
    if (on) {
      await page.getByTestId("shell-tab-workflows").tap();
      await expect(page).toHaveURL(/\/workflows$/);
      await expect(page.getByTestId("workflows-title")).toBeVisible();
      await expect(page.getByTestId("shell-tab-workflows")).toHaveAttribute("aria-current", "page");
    }
    await page.getByTestId("shell-tab-home").tap();
    await expect(page).toHaveURL((url) => url.pathname === "/");
    await expect(page.getByTestId("shell-tab-home")).toHaveAttribute("aria-current", "page");
    await expectTabsClear(page);
  });
}
