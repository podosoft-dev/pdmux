import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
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
    test(`at 320 in ${theme}: the servers tab and the dashboard draw the same readable circle`, async ({ page, baseURL }) => {
      {
        await mockWorkflowsSwitch(page, true);
        await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
        // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
        await mockAppearance(page, null);
        await mockAttention(page, 1, theme);
        await ready(page, "/terminals");
        await page.getByTestId("shell-tab-hosts").tap();
        await expect(page.getByTestId("workflow-inbox")).toHaveAttribute("data-count", "1");
        const column = {
          // A phone's Home count is on its tab (2026-12 redesign: the column has no menu on a phone).
          nav: expectAttention("the Home tab's count", await paintOf(page, "[data-testid='shell-tab-count']"), HEIGHT.nav),
          host: expectAttention("the host row's count", await paintOf(page, SURFACES.host)),
          inbox: expectAttention("the inbox count", await paintOf(page, `[data-testid='shell-sidebar'] ${SURFACES.inbox}`)),
        };
        for (const [name, paint] of Object.entries(column)) expectShape(name, paint);
        await page.screenshot({ path: test.info().outputPath(`servers-${theme}.png`) });

        await ready(page, "/");
        await expect(page.locator(SURFACES.card)).toBeVisible();
        const card = expectAttention("the card's count", await paintOf(page, SURFACES.card));
        expectShape("card", card);
        expect(new Set([column.nav.bg, column.host.bg, column.inbox.bg, card.bg]), "one hue").toEqual(new Set([card.bg]));
        await page.getByTestId("phone-home-needs").screenshot({ path: test.info().outputPath(`card-${theme}.png`) });
      }
    });
  }
});
