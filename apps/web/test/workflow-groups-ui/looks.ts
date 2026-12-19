import { join } from "node:path";
import type { Page } from "@playwright/test";

/** Nothing sticks out of the page, and no text in `within` but a name that says so with an ellipsis is cut. */
export async function clipped(page: Page, within = "main"): Promise<string[]> {
  return page.evaluate((part) => {
    const wide = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    const cut = [...document.querySelectorAll<HTMLElement>(`${part} *`)].filter((element) => {
      if (element.closest(".sr-only") || element.children.length > 0 || !element.textContent?.trim()) return false;
      // Words inside a line that ends with an ellipsis: the line is what is cut, and it says so.
      const around = getComputedStyle(element).display === "inline" ? element.parentElement : null;
      const line = around && getComputedStyle(around).textOverflow === "ellipsis" ? around : element;
      const box = line.getBoundingClientRect();
      const style = getComputedStyle(line);
      // A word for a screen reader alone (`sr-only`, also from a breakpoint on) is a 1px box on purpose.
      if (style.position === "absolute" && box.width <= 1 && box.height <= 1) return false;
      return box.right > innerWidth + 0.5 || box.height < 1 || (line.scrollWidth > line.clientWidth + 1 && style.overflow !== "visible" && style.textOverflow !== "ellipsis");
    }).map((element) => element.textContent!.trim().slice(0, 40));
    return [...wide, ...cut];
  }, within);
}

export async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`), fullPage: true });
}
