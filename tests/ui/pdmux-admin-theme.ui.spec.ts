import { expect, test, type Page } from "@playwright/test";
import english from "../../apps/web/src/lib/i18n/catalogs/admin-dashboard/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/admin-dashboard/ko.json";
import { adminState } from "../helpers/accounts";
import { mockAppearance } from "../helpers/appearance";
import { hydrated, ready } from "../helpers/pdmux-hydration";

/**
 * The admin console's theme switch, as PodoKit's `theme-mode.ui.spec.ts` checks it, with the
 * account's shared appearance record kept in the page.
 *
 * ⚠ WHY THIS AND NOT THE MANAGED SPEC. The managed spec chooses themes as the seeded
 * `admin@example.com`, and since the record's first write works (2026-12-13) every choice is
 * stored for that account for real: the record can end as `dark` (the write waits 500 ms and
 * the spec ends at once), and every later admin page, in any worker, adopts it on its first
 * read. The API cannot remove a record. `app-paths.ts` therefore names no page for the managed
 * spec, and this one covers the same switch.
 */
test.use({ storageState: adminState });

type Mode = "light" | "dark" | "system";

/** The managed toggle's items have no test id; their names come from either catalogue. */
function itemName(mode: Mode): RegExp {
  return new RegExp(`^\\s*(?:${english.theme[mode]}|${korean.theme[mode]})\\s*$`);
}

async function chooseTheme(page: Page, mode: Mode): Promise<void> {
  await page.getByTestId("theme-toggle").click();
  await page.getByRole("menuitem", { name: itemName(mode) }).click();
}

test("[TC-PDWEB-123] the admin console's theme is named on <html> in both modes, and is written to the record", async ({ page }) => {
  const writes = (await mockAppearance(page, null)) as { theme?: string }[];
  await page.emulateMedia({ colorScheme: "dark" });
  await ready(page, "/admin/users");
  const html = page.locator("html");

  await chooseTheme(page, "light");
  await expect(html).toHaveClass(/(^|\s)light(\s|$)/);
  await expect(html).not.toHaveClass(/(^|\s)dark(\s|$)/);
  // The page did write the choice, after its 500 ms wait, and wrote it to the mock.
  await expect.poll(() => writes.map((write) => write.theme), { timeout: 5_000 }).toContain("light");

  // The class is set before the page renders, not only after a choice.
  await page.reload();
  await expect(html).toHaveClass(/(^|\s)light(\s|$)/);
  await hydrated(page);

  await chooseTheme(page, "dark");
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(html).not.toHaveClass(/(^|\s)light(\s|$)/);

  // System follows the emulated dark scheme.
  await chooseTheme(page, "system");
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect.poll(() => writes.at(-1)?.theme, { timeout: 5_000 }).toBe("system");
});
