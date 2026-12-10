import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { BUILD, withFleet } from "../helpers/host-panel";
import { mockAppearance } from "../helpers/appearance";

/**
 * The host panel on a phone: the servers tab shows the same column, so the same panel sits at
 * its foot, a fingertip tall, above the four tabs, and never over the host list.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

test.describe("[TC-PDWEB-067] the host panel in the phone's servers tab", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ request }) => {
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved ?? { name: "default", isDefault: true, payload: { slots: [], focusId: null, hostPanelOpen: false } });
  });

  test("a 44px header above the tabs; unfolded it keeps to its share and the list stays clear", async ({ page, request, baseURL }) => {
    await withFleet(page, request, saved, { fillers: true, layout: { hostPanelOpen: false } });
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
    await mockAppearance(page, null);
    await ready(page, "/terminals");
    await page.getByTestId("shell-tab-hosts").tap();
    const panel = page.getByTestId("shell-host-panel");
    await expect(panel).toHaveAttribute("data-pdmux-panel-host", BUILD.id as string);

    const measure = () =>
      page.evaluate(() => {
        const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
        const tabs = [...document.querySelectorAll("[data-testid^='shell-tab-']")].map((tab) => tab.getBoundingClientRect().top);
        const content = document.querySelector("[data-pdmux-sidebar] [data-sidebar='content']") as HTMLElement;
        const sidebar = box("[data-pdmux-sidebar]");
        return {
          head: box("[data-testid='shell-host-panel-head']").height,
          panelTop: box("[data-testid='shell-host-panel']").top,
          panelBottom: box("[data-testid='shell-host-panel']").bottom,
          panelHeight: box("[data-testid='shell-host-panel']").height,
          footBottom: box("[data-pdmux-sidebar-foot]").bottom,
          contentBottom: content.getBoundingClientRect().bottom,
          contentScrolls: content.scrollHeight > content.clientHeight,
          sidebar: sidebar.height,
          tabsTop: Math.min(...tabs),
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });

    const folded = await measure();
    expect(folded.head).toBeGreaterThanOrEqual(44);
    expect(folded.footBottom).toBeLessThanOrEqual(folded.tabsTop + 0.5);
    expect(folded.contentBottom).toBeLessThanOrEqual(folded.panelTop + 0.5);
    expect(folded.overflowX).toBe(0);
    await page.screenshot({ path: test.info().outputPath("phone-folded.png") });

    await page.getByTestId("shell-host-panel-head").tap();
    await expect(panel).toHaveAttribute("data-pdmux-panel-open", "true");
    const open = await measure();
    expect(open.contentScrolls).toBe(true);
    expect(open.contentBottom).toBeLessThanOrEqual(open.panelTop + 0.5);
    expect(open.panelHeight).toBeLessThanOrEqual(open.sidebar * 0.4 + 1);
    expect(open.footBottom).toBeLessThanOrEqual(open.tabsTop + 0.5);
    expect(open.overflowX).toBe(0);
    await expect(page.getByTestId("shell-host-panel-resources").locator("li")).toHaveCount(4);
    await page.screenshot({ path: test.info().outputPath("phone-open.png") });
  });
});
