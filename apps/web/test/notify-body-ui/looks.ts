import { join } from "node:path";
import type { Page } from "@playwright/test";

/** Nothing sticks out of the page, and no text but a name that says so with an ellipsis is cut. */
export async function clipped(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wide = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    const cut = [...document.querySelectorAll<HTMLElement>("main *")].filter((element) => {
      if (element.closest(".sr-only") || element.children.length > 0 || !element.textContent?.trim()) return false;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.right > innerWidth + 0.5 || box.height < 1 || (element.scrollWidth > element.clientWidth + 1 && style.overflow !== "visible" && style.textOverflow !== "ellipsis");
    }).map((element) => element.textContent!.trim().slice(0, 40));
    return [...wide, ...cut];
  });
}

export async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  // Colours move for a moment after the theme is switched; a picture taken then shows neither.
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`), fullPage: true });
}
