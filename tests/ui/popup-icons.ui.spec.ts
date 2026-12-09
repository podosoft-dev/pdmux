import { expect, test } from "@playwright/test";
import { adminState } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

test.use({ storageState: adminState });

test("popup actions pair visible icons with accessible labels", async ({ page }) => {
  await ready(page, "/admin/users");
  const language = page.getByRole("button", { name: /^(Language|언어)$/ });
  await language.focus();
  await page.keyboard.press("Enter");
  const english = page.getByRole("menuitem", { name: "English", exact: true });
  await expect(english.locator("svg[data-popup-icon]")).toBeVisible();
  await expect(english.locator("svg[data-popup-icon]")).toHaveAttribute("aria-hidden", "true");
  await page.keyboard.press("Escape");
  await expect(language).toBeFocused();

  await page.getByTestId("theme-toggle").click();
  const theme = page.getByRole("menuitem", { name: /^(Light|라이트)$/ });
  await expect(theme.locator("svg[data-popup-icon]")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("row").filter({ has: page.getByRole("cell") }).first()
    .locator('button[data-slot="dropdown-menu-trigger"]').click();
  const manage = page.getByRole("menuitem", { name: /^(Manage|관리)$/ });
  await expect(manage.locator("svg[data-popup-icon]")).toBeVisible();
  await manage.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading").first().locator("svg[data-popup-icon]")).toBeVisible();
});
