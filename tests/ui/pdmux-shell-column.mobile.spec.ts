import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { MENU_COPY, expectMenu, mockAppearance, mockColumnFleet, probeMenu } from "../helpers/shell-column";

/**
 * The account menu on a phone. A phone has no host column since the 2026-12 redesign (the tab bar
 * holds the places, the hosts tab is `/hosts`), so the avatar and the language are at the top right
 * of home, and the menu also holds the settings the desktop rail's gear gives.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, locale: "ko-KR" });

test.describe("[TC-PDWEB-070] the account menu on a phone", () => {
  test("at 320 it fits, its entries are 44px, it holds the theme, and the language stays one tap", async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    await mockColumnFleet(page);
    await mockAppearance(page, null);
    await ready(page, "/");
    const head = page.getByTestId("phone-home-head");
    const language = head.getByRole("button", { name: "언어", exact: true });
    const box = await language.boundingBox();
    expect(box?.width, "the language button is not a fingertip wide").toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    await head.getByTestId("shell-user").tap();
    await expect(page.getByTestId("shell-user-menu")).toBeVisible();
    expectMenu(await probeMenu(page), 44, MENU_COPY.ko, "head");
    await page.screenshot({ path: test.info().outputPath("menu-320.png") });
    await page.keyboard.press("Escape");
  });
});
