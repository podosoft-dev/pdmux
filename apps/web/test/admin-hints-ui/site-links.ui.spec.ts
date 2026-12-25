import { expect, test } from "@playwright/test";
import adminEnglish from "../../src/lib/i18n/catalogs/admin-dashboard/en.json" with { type: "json" };
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json" with { type: "json" };
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { shot } from "../workflow-groups-ui/looks";

/** What the general settings say when the server refuses the address of a footer link. */
for (const [lang, { general, settings }] of Object.entries({
  en: { general: adminEnglish.general, settings: english.settings }, ko: { general: adminKorean.general, settings: korean.settings },
})) {
  test(`[TC-PDMCP-524] a refused footer link says what an address has to start with, and any other failure what it said before (${lang})`, async ({ page }) => {
    const codes = ["SITE_LINK_INVALID", "SITE_SETTING_INVALID"];
    await page.route("**/api/**", (route) => {
      if (route.request().method() !== "PUT") return route.fulfill({ json: [] });
      const code = codes.shift()!;
      return route.fulfill({ status: 400, json: { success: false, error: { code, message: "x", statusCode: 400 } } });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?part=settings&lang=${lang}`);
    await page.locator("#terms").fill("example.com/terms");
    const save = page.getByRole("button", { name: general.save, exact: true });
    const said = (text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });
    await save.click();
    await expect(said(settings.siteLinkInvalid)).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(300);
    await shot(page, `site-link-refused-${lang}`);
    await expect(page.locator("#terms")).toHaveValue("example.com/terms");
    await save.click();
    await expect(said(general.saveError)).toBeVisible();
    expect(codes).toEqual([]);
  });
}
