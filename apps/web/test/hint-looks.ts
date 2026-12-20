import { expect, type Locator, type Page } from "@playwright/test";

/** What the browser checks of the pages ask of a circled i: it stands beside its label, is big enough, and says what it says. */
export const hintOf = (scope: Page | Locator, label: string, help = "Help: {topic}"): Locator => scope.getByRole("button", { name: help.replace("{topic}", label), exact: true });

type Beside = { name: string; gap: number; off: number; width: number; height: number; right: number; covers: string[] };

/** Every circled i in `within`: how far from its label or title, how far off its line, its size, and what it lies over. */
export async function besides(page: Page, within: string): Promise<Beside[]> {
  return page.evaluate((part) => {
    const pressed = "button, a[href], input, textarea, [role=switch], [role=checkbox], [role=combobox]";
    return [...document.querySelectorAll<HTMLElement>(`${part} [data-testid="info-hint"]`)].filter((one) => one.getClientRects().length > 0).map((hint) => {
      let row: Element = hint;
      while (!row.previousElementSibling) row = row.parentElement!;
      const [label, box] = [row.previousElementSibling.getBoundingClientRect(), hint.getBoundingClientRect()];
      const covers = [...document.querySelectorAll<HTMLElement>(part)].flatMap((root) => [...root.querySelectorAll<HTMLElement>(pressed)]).filter((other) => {
        if (other === hint || other.closest(".sr-only") || other.getAttribute("aria-hidden") === "true") return false;
        const at = other.getBoundingClientRect();
        if (at.width <= 1 || at.height <= 1) return false;
        return at.left < box.right - 0.5 && at.right > box.left + 0.5 && at.top < box.bottom - 0.5 && at.bottom > box.top + 0.5;
      }).map((other) => other.getAttribute("aria-label") ?? other.id ?? other.tagName);
      return { name: hint.getAttribute("aria-label") ?? "", gap: box.left - label.right, off: Math.abs(label.top + label.height / 2 - (box.top + box.height / 2)), width: box.width, height: box.height, right: box.right, covers };
    });
  }, within);
}

/** Each stands right after its words and on their line, inside the page and over nothing that is pressed. */
export async function expectBeside(page: Page, within: string, { touch = false, count }: { touch?: boolean; count: number }): Promise<void> {
  const all = await besides(page, within);
  expect(all.map((one) => one.name), within).toHaveLength(count);
  const { width } = page.viewportSize()!;
  for (const one of all) {
    expect(one.gap, `${one.name}: before it`).toBeGreaterThanOrEqual(-0.5);
    expect(one.gap, `${one.name}: far from its label`).toBeLessThanOrEqual(8);
    expect(one.off, `${one.name}: off its line`).toBeLessThanOrEqual(3);
    expect(one.right, `${one.name}: outside`).toBeLessThanOrEqual(width);
    expect(one.covers, `${one.name}: lies over`).toEqual([]);
    if (touch) expect([one.width, one.height], `${one.name}: for a finger`).toEqual([44, 44]);
  }
}

/** Makes the window as tall as the page, so a picture of the whole page does not resize it: a browser that resizes for a picture forgets that it is a phone, and draws the hints for a mouse. */
export async function tall(page: Page): Promise<void> {
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width, height: Math.max(height, await page.evaluate(() => document.documentElement.scrollHeight)) });
}

/** A window on the narrowest phone whose title is longer than it: the title ends with an ellipsis, the hint is still there to press, and nothing is pushed out at the right. */
export async function expectLongTitleFits(page: Page, window: string): Promise<void> {
  await page.locator(`${window} [data-slot=dialog-title] .truncate`).evaluate((title) => { title.textContent = "A_title_that_is_much_longer_than_the_narrowest_phone_is_wide"; });
  const hints = await besides(page, window);
  const { width } = page.viewportSize()!;
  expect(hints.filter((one) => one.covers.length > 0 || one.right > width)).toEqual([]);
  expect(await page.locator(window).evaluate((part) => {
    const edge = part.getBoundingClientRect().right;
    const out = [...part.querySelectorAll<HTMLElement>("input, button, textarea")].filter((one) => !one.closest(".sr-only") && one.getBoundingClientRect().right > edge + 0.5);
    return { edge: edge <= innerWidth, out: out.map((one) => one.id || one.textContent!.trim()) };
  })).toEqual({ edge: true, out: [] });
}

/** The text is behind the hint and nowhere in the open, and a press on the hint shows it. */
export async function expectBehind(page: Page, scope: Page | Locator, label: string, text: string, help?: string): Promise<void> {
  const drawn = await page.evaluate((words) => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found: string[] = [];
    while (walk.nextNode()) if (walk.currentNode.textContent?.includes(words) && !walk.currentNode.parentElement?.closest(".sr-only, script")) found.push(walk.currentNode.textContent);
    return found;
  }, text.split("\n")[0]!);
  expect(drawn, `${label}: in the open`).toEqual([]);
  const hint = hintOf(scope, label, help);
  await hint.click();
  await expect(page.getByTestId("info-hint-content")).toContainText(text.split("\n")[0]!);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
  // A pointer left on the hint would show it again, and take the next Escape.
  await page.mouse.move(0, 0);
}
