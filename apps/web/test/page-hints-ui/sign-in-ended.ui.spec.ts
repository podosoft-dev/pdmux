import { expect, test } from "@playwright/test";
import { NOTICE_CASES, NOTICE_SIZES, picture, press, wholeAndPressable } from "../sign-in-notice";
import { serve } from "./server";

/** The hosts page (the phone's hosts tab) and the phone's home, when the server ended the sign-in. */
for (const { width, height, touch } of NOTICE_SIZES) {
  const parts = width < 700 ? ["hosts-screen", "phone-home"] : ["hosts-screen"];
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    for (const part of parts) {
      for (const { name, query, shown } of NOTICE_CASES) {
        test(`[TC-PDDESKTOP-080] ${part}, ${name}: the notice ${shown ? "is whole and its button signs in" : "is not drawn"}`, async ({ page }) => {
          await serve(page);
          for (const scheme of ["light", "dark"] as const) {
            await page.goto(`/?part=${part}&desktop&${query}${scheme === "dark" ? "&dark" : ""}`);
            await expect(page.getByTestId(part === "phone-home" ? "phone-home" : "hosts-panel")).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            if (shown) await wholeAndPressable(page, touch);
            else await expect(page.getByTestId("desktop-sign-in-ended")).toHaveCount(0);
            await picture(page, `${part}-${name}-${width}x${height}-${scheme}`);
          }
          if (shown) await press(page);
        });
      }
    }
  });
}

/** The desktop app's avatar menu: it goes by the sign-in, not by whether the server answers now. */
for (const { width, height, touch } of NOTICE_SIZES.filter((size) => size.width === 320 || size.width === 1440)) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    for (const lang of ["en", "ko"]) {
      for (const { state, signedIn, says } of [
        { state: "in", signedIn: true, says: "Robin Example" },
        { state: "away", signedIn: true, says: "Robin Example" },
        { state: "unnamed", signedIn: true, says: null },
        { state: "person", signedIn: false, says: null },
      ]) {
        test(`[TC-PDDESKTOP-080] avatar menu, ${state}, ${lang}: ${signedIn ? "says who is signed in and signs out" : "signs in"}`, async ({ page }) => {
          await serve(page);
          for (const scheme of ["light", "dark"] as const) {
            await page.goto(`/?part=desktop-menu&desktop&lang=${lang}&signin=${state}${scheme === "dark" ? "&dark" : ""}`);
            await page.getByTestId("shell-user").click();
            const menu = page.getByTestId("shell-user-menu");
            await expect(menu).toBeVisible();
            await page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((animation) => animation.finished)]));
            await expect(menu.getByTestId("shell-user-signin")).toHaveCount(signedIn ? 0 : 1);
            await expect(menu.getByTestId("shell-user-signout")).toHaveCount(signedIn ? 1 : 0);
            await expect(menu.getByTestId("shell-user-identity")).toHaveCount(signedIn ? 1 : 0);
            if (says) await expect(menu.getByTestId("shell-user-identity")).toContainText(says);
            const box = (await menu.boundingBox())!;
            expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, "the menu leaves the screen").toBe(true);
            await picture(page, `menu-${state}-${width}x${height}-${lang}-${scheme}`);
          }
        });
      }
    }
  });
}
