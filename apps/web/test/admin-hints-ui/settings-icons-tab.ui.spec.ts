import { expect, test } from "@playwright/test";

/** The server settings page as its route draws it: the icon settings exist only while their tab is open. */
test("[TC-PDHOST-152] the icon settings are neither drawn nor read while another tab is open", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/identity-icons", (route) => {
    reads += 1;
    return route.fulfill({ json: { icons: [] } });
  });
  await page.goto("/?part=settings");
  const tabs = page.getByRole("tab");
  const icons = page.getByTestId("identity-icon-settings");
  // The General tab: its favicon uploader is the one file input on the page.
  await expect(page.locator('input[type="file"]')).toHaveCount(1);
  await expect(icons).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  expect(reads).toBe(0);

  await page.getByTestId("settings-icons-tab").click();
  await expect(icons).toBeVisible();
  await expect(page.getByTestId("identity-icon-ubuntu")).toBeVisible();
  expect(reads).toBe(1);

  await tabs.first().click();
  await expect(icons).toHaveCount(0);
  await expect(page.locator('input[type="file"]')).toHaveCount(1);
});
