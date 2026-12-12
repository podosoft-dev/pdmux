import { test, expect } from "../helpers/pdmux-test";
import { hydrated, ready } from "../helpers/hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { MENU_COPY, expectMenu, mockAppearance, mockColumnFleet, probeMenu, showFirstHost } from "../helpers/shell-column";

/**
 * The account menu on a desktop, opened from the rail's avatar. The column's menu and footer that
 * TC-PDWEB-069 measured here are a phone's only since the 2026-12 redesign (B): the rail carries
 * the places, the language, the settings and the person at desktop widths, so those claims live in
 * `.mobile.spec.ts` and the rail's in TC-PDWEB-077.
 *
 * Measured before (2026-12-10, 1280×900): the menu opened from the footer repeated the identity
 * and the column's Settings/Sessions/Workflows.
 */

test.use({ viewport: { width: 1280, height: 900 } });

let saved: SavedLayout | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
});
test.afterEach(async ({ page, request }) => {
  await page.close();
  await writeLayout(request, saved);
});

async function openColumn(page: import("@playwright/test").Page, request: import("@playwright/test").APIRequestContext, layout: Record<string, unknown>): Promise<void> {
  // The layout is read by the server while it renders, so it is seeded through the API.
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), sidebarOpen: true, ...layout } });
  await mockColumnFleet(page);
  await ready(page, "/terminals");
  await showFirstHost(page, false);
}

test.describe("[TC-PDWEB-070] the account menu on a desktop", () => {
  test("it holds the identity and the theme and no navigation; the keyboard chooses a theme that persists", async ({ page, request }) => {
    const writes = await mockAppearance(page, { theme: "light", locale: "en" });
    await page.emulateMedia({ colorScheme: "light" });
    await openColumn(page, request, { sidebarWidth: 300, hostPanelOpen: false });
    const html = page.locator("html");
    await expect(html).toHaveClass(/(^|\s)light(\s|$)/);

    // Keyboard: the avatar is a button, Enter opens the menu, arrows reach the theme.
    const trigger = page.locator("[data-testid='shell-rail-foot'] [data-testid='shell-user']");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("shell-user-menu")).toBeVisible();
    expectMenu(await probeMenu(page), 28, MENU_COPY.en, "rail");
    await page.screenshot({ path: test.info().outputPath("menu-light.png") });

    await page.getByRole("menuitemradio", { name: "Dark" }).focus();
    await page.keyboard.press("Enter");
    // Applied at once, and saved through the same preference the managed switch writes: this
    // browser's mode-watcher key and the account's shared record.
    await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
    expect(await page.evaluate(() => localStorage.getItem("mode-watcher-mode"))).toBe("dark");
    await expect.poll(() => writes.at(-1)).toEqual({ theme: "dark", locale: "en" });

    await page.reload();
    await hydrated(page);
    await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
    await expect(async () => {
      await trigger.click();
      await expect(page.getByRole("menuitemradio", { name: "Dark" })).toHaveAttribute("aria-checked", "true", { timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    // In dark, with an entry highlighted, every label still reads at 4.5:1.
    await page.getByRole("menuitemradio", { name: "System" }).hover();
    expectMenu(await probeMenu(page), 28, MENU_COPY.en, "rail");
    await page.screenshot({ path: test.info().outputPath("menu-dark.png") });
    await page.keyboard.press("Escape");
  });
});
