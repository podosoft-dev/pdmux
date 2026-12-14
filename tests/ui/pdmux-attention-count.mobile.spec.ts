import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { HEIGHT, SURFACES, expectAttention, expectShape, mockAttention, paintOf } from "../helpers/attention";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { mockAppearance } from "../helpers/appearance";

/**
 * The same attention badge on a phone, in Korean: the servers tab carries the column's
 * counts, the dashboard the card's. A fingertip does not make the circle bigger; the row
 * around it is the target.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, viewport: { width: 320, height: 640 }, locale: "ko-KR" });

test.describe("[TC-PDWEB-068] the attention badge on a phone", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`at 320 in ${theme}: home's tab, inbox and card draw the same readable circle`, async ({ page, baseURL }) => {
      {
        await mockWorkflowsSwitch(page, true);
        await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
        // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
        await mockAppearance(page, null);
        await mockAttention(page, 1, theme);
        // A phone has no host column since the 2026-12 redesign: the inbox is in home's header,
        // and the Home tab carries the count.
        await ready(page, "/");
        const inbox = page.getByTestId("phone-home-head").getByTestId("workflow-inbox");
        await expect(inbox).toHaveAttribute("data-count", "1");
        await expect(page.locator(SURFACES.card)).toBeVisible();
        const paints = {
          nav: expectAttention("the Home tab's count", await paintOf(page, "[data-testid='shell-tab-count']"), HEIGHT.nav),
          inbox: expectAttention("the inbox count", await paintOf(page, `[data-testid='phone-home-head'] ${SURFACES.inbox}`)),
          card: expectAttention("the card's count", await paintOf(page, SURFACES.card)),
        };
        for (const [name, paint] of Object.entries(paints)) expectShape(name, paint);
        expect(new Set(Object.values(paints).map((paint) => paint.bg)), "one hue").toEqual(new Set([paints.card.bg]));
        await page.getByTestId("phone-home-needs").screenshot({ path: test.info().outputPath(`card-${theme}.png`) });
      }
    });
  }
});
