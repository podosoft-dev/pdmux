import { expect, test } from "@playwright/test";
import { NOTICE_CASES, NOTICE_SIZES, picture, press, wholeAndPressable } from "../sign-in-notice";
import { serve } from "./server";

/** The list column of the terminal page, at its own width, when the server ended the sign-in. A phone has no column. */
for (const { width, height, touch } of NOTICE_SIZES.filter((size) => size.width >= 700)) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    for (const lang of ["en", "ko"]) {
      for (const { name, query, shown } of NOTICE_CASES) {
        test(`[TC-PDDESKTOP-080] list column, ${name}, ${lang}: the notice ${shown ? "is whole and its button signs in" : "is not drawn"}`, async ({ page }) => {
          await serve(page, []);
          for (const scheme of ["light", "dark"] as const) {
            await page.goto(`/?part=list&lang=${lang}&${query}${scheme === "dark" ? "&dark" : ""}`);
            await page.addStyleTag({ content: "[data-pdmux-sidebar] { width: 232px !important }" });
            await expect(page.locator("[data-pdmux-sidebar]")).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            if (shown) await wholeAndPressable(page, touch);
            else await expect(page.getByTestId("desktop-sign-in-ended")).toHaveCount(0);
            await picture(page, `list-${name}-${width}x${height}-${lang}-${scheme}`);
          }
          if (shown) await press(page);
        });
      }
    }
  });
}
