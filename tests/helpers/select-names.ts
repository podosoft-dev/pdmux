import { expect, type Locator } from "@playwright/test";

/** How a closed select shows a name: whether its text is cut short, and how. */
export async function triggerText(trigger: Locator): Promise<{ truncated: boolean; ellipsis: boolean }> {
  return trigger.locator('[data-select-name="trigger"]').evaluate((span) => ({
    truncated: span.scrollWidth > span.clientWidth,
    ellipsis: getComputedStyle(span).textOverflow === "ellipsis",
  }));
}

/**
 * A closed select ends a long name in an ellipsis and keeps a short one whole.
 * `long` is whether the name is wider than the control at this size.
 */
export async function expectTriggerText(trigger: Locator, long: boolean): Promise<void> {
  const shown = await triggerText(trigger);
  expect(shown.truncated, long ? "a long name is cut short in the closed select" : "a short name is shown whole").toBe(long);
  if (long) expect(shown.ellipsis, "the cut ends in an ellipsis").toBe(true);
}

/**
 * An open list shows an item in full: no text of the item runs past the item, the
 * list or the screen, and nothing is clipped at the bottom. Measured on laid-out
 * text, not on whether the item exists.
 */
export async function expectOptionWhole(option: Locator, width: number): Promise<void> {
  const result = await option.evaluate((item, screenWidth) => {
    const list = item.closest('[data-slot="select-content"]') ?? item.closest('[role="listbox"]') ?? item.parentElement!;
    const box = item.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();
    const problems: string[] = [];
    if (item.scrollWidth > item.clientWidth + 1) problems.push(`item scrollWidth ${item.scrollWidth} > ${item.clientWidth}`);
    if (item.scrollHeight > item.clientHeight + 1) problems.push(`item scrollHeight ${item.scrollHeight} > ${item.clientHeight}`);
    if (listBox.left < -1 || listBox.right > screenWidth + 1) problems.push(`list ${listBox.left}..${listBox.right} is off the ${screenWidth}px screen`);
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      // The list's own box, not the item's: the item is as wide as the trigger plus the list's padding, so it can
      // reach a few pixels past the list while its text is whole. The text is what must not be cut.
      if (text.right > listBox.right + 1 || text.left < listBox.left - 1) problems.push(`text "${node.textContent.trim().slice(0, 20)}" ${Math.round(text.left)}..${Math.round(text.right)} is outside the list ${Math.round(listBox.left)}..${Math.round(listBox.right)}`);
      if (text.right > box.right + 1 || text.left < box.left - 1 || text.bottom > box.bottom + 1) {
        problems.push(`text "${node.textContent.trim().slice(0, 20)}" ends at ${Math.round(text.right)}x${Math.round(text.bottom)} outside the item ${Math.round(box.right)}x${Math.round(box.bottom)}`);
      }
    }
    for (const span of Array.from(item.querySelectorAll<HTMLElement>("[data-select-name], [data-select-email]"))) {
      if (span.scrollWidth > span.clientWidth + 1) problems.push(`${span.dataset.selectName ?? "email"} span is clipped`);
    }
    return problems;
  }, width);
  expect(result, "the open list shows the name in full").toEqual([]);
}

/**
 * A word that fits on a line is not broken across two: the list wraps at spaces and cuts
 * inside a word only when the word alone is wider than the item. Returns the words that
 * were split although they are narrower than the item.
 */
export async function splitWords(option: Locator): Promise<string[]> {
  return option.evaluate((item) => {
    const split: string[] = [];
    const itemWidth = item.getBoundingClientRect().width;
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      for (const match of text.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index ?? 0);
        range.setEnd(node, (match.index ?? 0) + match[0].length);
        const rects = Array.from(range.getClientRects());
        const lines = new Set(rects.map((rect) => Math.round(rect.top)));
        // The pieces add up to the word's whole width; if that fits a line, the break was needless.
        const whole = rects.reduce((sum, rect) => sum + rect.width, 0);
        if (lines.size > 1 && whole < itemWidth - 48) split.push(match[0]);
      }
    }
    return split;
  });
}
