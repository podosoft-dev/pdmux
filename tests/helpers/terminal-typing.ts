import type { Locator, Page } from "@playwright/test";
import { expect } from "./pdmux-test";

/**
 * Type a line into a terminal the way a phone does: a tap gives the terminal the keyboard, and the
 * keys go to the terminal itself.
 */
export async function typeLine(page: Page, surface: Locator, line: string): Promise<void> {
  await surface.tap();
  await expect
    .poll(() => surface.evaluate((element) => element.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA"), {
      timeout: 10_000,
      message: "a tap did not give the terminal the keyboard",
    })
    .toBe(true);
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}
