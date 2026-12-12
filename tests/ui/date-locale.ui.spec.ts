import { expect, test } from "@playwright/test";
import { adminState } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const KOREAN_TIME = /오[전후] \d{1,2}:\d{2}/;
const ENGLISH_TIME = /\d{1,2}:\d{2}(:\d{2})? [AP]M/;

// A date follows the app's language, never the browser's: a Korean screen in an English
// browser once printed "12/12/2026, 6:53:53 PM". (The server formats with the same
// locale, so server-rendered dates no longer change at hydration; the unit test
// format-date-time.test.ts checks the helper on its own.)
for (const [app, browserLocale] of [["ko", "en-US"], ["en", "ko-KR"]] as const) {
  test(`dates follow the app's language (${app}) in a ${browserLocale} browser`, async ({ browser }) => {
    const context = await browser.newContext({ storageState: adminState, locale: browserLocale });
    try {
      await context.addCookies([{ name: "locale", value: app, url: base }]);
      const page = await context.newPage();
      await ready(page, "/admin/sessions");
      // A saved account language wins over the cookie: read what the page is actually in.
      const lang = (await page.locator("html").getAttribute("lang")) ?? "";
      test.skip(!lang.startsWith(app), `the admin account's saved language (${lang}) overrides the cookie`);
      const [wanted, other] = app === "ko" ? [KOREAN_TIME, ENGLISH_TIME] : [ENGLISH_TIME, KOREAN_TIME];

      const cells = await page.locator("main tbody td").allInnerTexts();
      const dates = cells.filter((text) => wanted.test(text) || other.test(text));
      expect(dates.length, "the sessions table shows dates").toBeGreaterThan(0);
      expect(dates.filter((text) => !wanted.test(text)), `dates not in ${app}`).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
