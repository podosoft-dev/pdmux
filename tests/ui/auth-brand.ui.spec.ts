import { expect, test } from "@playwright/test";
import { anonState } from "../helpers/accounts";
import { ready } from "../helpers/pdmux-hydration";

test.use({ storageState: anonState });

for (const scheme of ["light", "dark"] as const) {
  test(`[TC-PDWEB-114] the divider's line is the border token, ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await ready(page, "/login");
    await expect(page.getByTestId("login-alternatives-divider")).toBeVisible();
    const colours = await page.evaluate(() => {
      const line = document.querySelector('[data-testid="login-alternatives-divider"] span') as HTMLElement;
      const probe = document.createElement("div");
      probe.className = "bg-border";
      document.body.appendChild(probe);
      const token = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { line: getComputedStyle(line).backgroundColor, token };
    });
    expect(colours.line, "the divider line is not the border token").toBe(colours.token);
  });
}

for (const width of [1440, 390]) {
  test(`[TC-PDWEB-114] sign-in names the product and sets the alternatives apart at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await ready(page, "/login");
    const brand = page.getByTestId("auth-brand");
    await expect(brand).toBeVisible();
    await expect(brand.locator("img")).toBeVisible();
    const card = page.locator('[data-slot="card"]').first();
    const [b, c] = await Promise.all([brand.boundingBox(), card.boundingBox()]);
    expect(b && c, "brand and card are drawn").toBeTruthy();
    expect(b!.y + b!.height, "the brand sits above the card").toBeLessThanOrEqual(c!.y);

    const submit = page.getByRole("button", { name: "Sign in", exact: true });
    const alternative = page.getByRole("button", { name: /passkey|sign-in link|code/i }).first();
    await expect(alternative).toBeVisible();
    const divider = page.getByTestId("login-alternatives-divider");
    await expect(divider).toBeVisible();
    const [s, d, a] = await Promise.all([submit.boundingBox(), divider.boundingBox(), alternative.boundingBox()]);
    expect(d!.y, "the divider is between the sign-in button and the alternatives").toBeGreaterThan(s!.y + s!.height);
    expect(a!.y, "the alternatives follow the divider").toBeGreaterThan(d!.y + d!.height);

    const fill = (l: typeof submit) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
    expect(await fill(submit), "the password sign-in is the one filled button").not.toBe(await fill(alternative));
  });
}
