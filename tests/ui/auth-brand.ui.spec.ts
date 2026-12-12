import { expect, test } from "@playwright/test";
import { anonState } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

test.use({ storageState: anonState });

/** Contrast of the divider's line against the card it sits on, read from the painted colours. */
async function dividerContrast(page: import("@playwright/test").Page): Promise<number> {
  return page.evaluate(() => {
    const rgb = (css: string): [number, number, number, number] => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, 1];
    };
    const lum = ([r, g, b]: number[]) => {
      const c = [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const line = document.querySelector('[data-testid="login-alternatives-divider"] span') as HTMLElement;
    const card = document.querySelector('[data-slot="card"]') as HTMLElement;
    // Paint the line's colour over the card's, as the browser does, then compare.
    const cardRgb = rgb(getComputedStyle(card).backgroundColor);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.fillStyle = `rgb(${cardRgb[0]} ${cardRgb[1]} ${cardRgb[2]})`;
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = getComputedStyle(line).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    const [hi, lo] = [lum([r, g, b]), lum(cardRgb)].sort((a, c) => c - a);
    return (hi + 0.05) / (lo + 0.05);
  });
}

for (const scheme of ["light", "dark"] as const) {
  test(`[TC-PDWEB-114] the divider's line can be seen on the card, ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await ready(page, "/login");
    await expect(page.getByTestId("login-alternatives-divider")).toBeVisible();
    const ratio = await dividerContrast(page);
    expect(ratio, `the divider line is ${ratio.toFixed(2)}:1 against the card`).toBeGreaterThanOrEqual(1.3);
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
