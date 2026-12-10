import { test, expect } from "../helpers/pdmux-test";
import { hydrated, ready } from "../helpers/hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { mockApprovals, workflowsOn } from "../helpers/attention";
import { MENU_COPY, expectColumn, expectMenu, mockAppearance, mockColumnFleet, probeColumn, probeMenu, setPanel, showFirstHost } from "../helpers/shell-column";

/**
 * The host column on a desktop. The same structure as on a phone (`.mobile.spec.ts`), at the
 * desktop's density: the menu in two columns of 32px entries, the host list, the host panel, and
 * the footer whose row opens the account menu.
 *
 * Measured before (2026-12-10, 1280×900): six rows of menu (212px) above the list; the footer
 * held the account row, the language and a theme button, and the menu opened from it repeated the
 * identity and the column's Settings/Sessions/Workflows.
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
  await ready(page, "/");
  await showFirstHost(page, false);
}

test.describe("[TC-PDWEB-069] the host column on a desktop", () => {
  for (const open of [false, true]) {
    test(`at the default width, panel ${open ? "open" : "folded"}: two columns of whole entries, the first host whole`, async ({ page, request }) => {
      await openColumn(page, request, { sidebarWidth: 300, hostPanelOpen: open });
      await setPanel(page, open, false);
      const probe = await probeColumn(page);
      expectColumn(probe, 2);
      // Three rows of 32px: the list starts where the fourth menu row used to.
      expect(probe.nav.every((entry) => Math.round(entry.box.height) === 32), "desktop entries are not 32px").toBe(true);
      await page.locator("[data-pdmux-sidebar]").screenshot({ path: test.info().outputPath(`column-${open ? "open" : "folded"}.png`) });
    });
  }

  test("at the narrowest width the menu is one column, and no entry is cut", async ({ page, request }) => {
    await openColumn(page, request, { sidebarWidth: 180, hostPanelOpen: false });
    expectColumn(await probeColumn(page), 1);
    await page.locator("[data-pdmux-sidebar]").screenshot({ path: test.info().outputPath("column-narrow.png") });
  });

  // Measured before (2026-12-10, the review's admin at 1440×900): a saved 235px column in Korean
  // kept one column of six rows, because a container query at 17rem decided, sized for English
  // with a "99+" beside "Workflows". The labels decide now, and the count takes no row width.
  test("at a 235px column in Korean the menu keeps two columns, and a 99+ count sits on the icon", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    const restore = await workflowsOn(request);
    try {
      await mockAppearance(page, { theme: "light", locale: "ko" });
      await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
      await mockApprovals(page, 120);
      await openColumn(page, request, { sidebarWidth: 235, hostPanelOpen: false });
      const count = page.getByTestId("shell-nav-count");
      await expect(count.locator("[aria-hidden='true']")).toHaveText("99+");
      expectColumn(await probeColumn(page), 2);

      const box = await page.evaluate(() => {
        const rect = (el: Element | null): { left: number; right: number; top: number; bottom: number } => {
          const r = el!.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        const entry = document.querySelector("[data-testid='shell-nav-workflows']");
        return {
          row: rect(entry),
          icon: rect(entry!.querySelector("svg")),
          label: rect(entry!.querySelector("[data-pdmux-nav-label]")),
          count: rect(document.querySelector("[data-testid='shell-nav-count']")),
        };
      });
      expect(box.count.right, "the count covers the label").toBeLessThanOrEqual(box.label.left + 0.5);
      expect(box.count.left, "the count runs out of its row (the row clips it)").toBeGreaterThanOrEqual(box.row.left - 0.5);
      expect(box.count.top, "the count runs out of its row (the row clips it)").toBeGreaterThanOrEqual(box.row.top - 0.5);
      expect(box.count.top < box.icon.top && box.count.left < box.icon.right && box.count.right > box.icon.right, "the count is not on the icon's top-right corner").toBe(true);
      // Drawn before the label, spoken after it, with the count in full.
      const label = (await page.locator("[data-testid='shell-nav-workflows'] [data-pdmux-nav-label]").textContent())?.trim() ?? "";
      await expect(page.getByTestId("shell-nav-workflows")).toHaveAccessibleName(new RegExp(`^${label}\\s.*120`));
      await page.locator("[data-pdmux-sidebar]").screenshot({ path: test.info().outputPath("column-235-ko.png") });
    } finally {
      await restore();
    }
  });
});

test.describe("[TC-PDWEB-070] the account menu on a desktop", () => {
  test("it holds the theme and nothing the footer or the column repeats; the keyboard chooses a theme that persists", async ({ page, request }) => {
    const writes = await mockAppearance(page, { theme: "light", locale: "en" });
    await page.emulateMedia({ colorScheme: "light" });
    await openColumn(page, request, { sidebarWidth: 300, hostPanelOpen: false });
    const html = page.locator("html");
    await expect(html).toHaveClass(/(^|\s)light(\s|$)/);

    // Keyboard: the row is a button, Enter opens the menu, arrows reach the theme.
    const trigger = page.locator("[data-pdmux-sidebar-foot] [data-testid='shell-user']");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("shell-user-menu")).toBeVisible();
    expectMenu(await probeMenu(page), 28, MENU_COPY.en);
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
    expectMenu(await probeMenu(page), 28, MENU_COPY.en);
    await page.screenshot({ path: test.info().outputPath("menu-dark.png") });
    await page.keyboard.press("Escape");
  });
});
