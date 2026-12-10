import { devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { MENU_COPY, expectColumn, expectMenu, mockAppearance, mockColumnFleet, probeColumn, probeMenu, setPanel, showFirstHost } from "../helpers/shell-column";

/**
 * The host column in the phone's servers tab: the desktop's structure (`.ui.spec.ts`) with 44px
 * entries. The fourth sidebar review of 2026-12-10 started here.
 *
 * Measured before, on a 320×568 phone (iPhone SE class) with the host panel open: six rows of menu
 * (284px) and a 208px panel left no host row at all, and the panel covered the last two menu
 * entries. At 390×664 the first host row sat under the panel. Folded, the panel left one row.
 */

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, locale: "ko-KR" });

let saved: SavedLayout | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
});
test.afterEach(async ({ page, request }) => {
  await page.close();
  await writeLayout(request, saved);
});

async function servers(page: import("@playwright/test").Page, request: import("@playwright/test").APIRequestContext, baseURL: string | undefined, open: boolean): Promise<void> {
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), hostPanelOpen: open } });
  await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
  await mockColumnFleet(page);
  await mockAppearance(page, null);
  await ready(page, "/");
  await page.getByTestId("shell-tab-hosts").tap();
  await showFirstHost(page, true);
  await setPanel(page, open, true);
}

test.describe("[TC-PDWEB-069] the host column in the phone's servers tab", () => {
  for (const [width, height] of [[320, 568], [390, 664]] as const) {
    for (const open of [true, false]) {
      test(`at ${width}×${height}, panel ${open ? "open" : "folded"}: two columns of whole 44px entries, the first host whole and uncovered`, async ({ page, request, baseURL }) => {
        await page.setViewportSize({ width, height });
        await servers(page, request, baseURL, open);
        const probe = await probeColumn(page);
        expectColumn(probe, 2);
        expect(probe.nav.every((entry) => Math.round(entry.box.height) === 44), "touch entries are not 44px").toBe(true);
        expect(probe.panelHead!.height, "the panel's header is not a fingertip tall").toBeGreaterThanOrEqual(44);
        await page.screenshot({ path: test.info().outputPath(`servers-${width}x${height}-${open ? "open" : "folded"}.png`) });
        if (open) {
          // Measured before (2026-12-10): the body ended mid-row (the swap line cut in half at 320,
          // the agent line at 390) with nothing to say it scrolls. It fades while more is below.
          const body = page.getByTestId("shell-host-panel-body");
          const fade = (): Promise<{ more: boolean; mask: string }> =>
            body.evaluate((el) => {
              const style = getComputedStyle(el) as CSSStyleDeclaration & { webkitMaskImage?: string };
              return { more: el.scrollHeight - el.clientHeight - el.scrollTop > 1, mask: style.maskImage || style.webkitMaskImage || "none" };
            });
          const before = await fade();
          expect(before.more, "the panel's body is not clipped here, so the fade is unmeasured").toBe(true);
          expect(before.mask, "a clipped body ends mid-row with nothing to say it scrolls").toContain("linear-gradient");
          await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
          await expect.poll(async () => (await fade()).mask, { message: "the fade stays once the body's end is in view" }).toBe("none");
        }
      });
    }
  }
});

test.describe("[TC-PDWEB-070] the account menu on a phone", () => {
  test("at 320 it fits, its entries are 44px, it holds the theme, and the language stays one tap", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await servers(page, request, baseURL, false);
    const language = page.locator("[data-pdmux-sidebar-foot]").getByRole("button", { name: "언어", exact: true });
    const box = await language.boundingBox();
    expect(box?.width, "the language button is not a fingertip wide").toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);

    // The footer row truncates the address instead of pushing the globe out.
    const row = await page.evaluate(() => {
      const foot = document.querySelector("[data-pdmux-sidebar-foot]")!.getBoundingClientRect();
      const email = document.querySelector("[data-testid='shell-user'] .text-xs") as HTMLElement;
      return { footRight: foot.right, emailRight: email.getBoundingClientRect().right, ellipsis: getComputedStyle(email).textOverflow, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    expect(row.ellipsis).toBe("ellipsis");
    expect(row.emailRight).toBeLessThanOrEqual(row.footRight);
    expect(row.overflowX).toBe(0);

    await page.locator("[data-pdmux-sidebar-foot] [data-testid='shell-user']").tap();
    await expect(page.getByTestId("shell-user-menu")).toBeVisible();
    expectMenu(await probeMenu(page), 44, MENU_COPY.ko);
    await page.screenshot({ path: test.info().outputPath("menu-320.png") });
    await page.keyboard.press("Escape");
  });
});
