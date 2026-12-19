import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The host and repository selects of the git panel, and the files panel's host select, drawn by
 * the real components with the real stylesheet (`Harness.svelte`), no server. A name a person
 * typed must stay inside its own box: the text's right edge against the chevron's left edge.
 */
const LATIN = "build-machine-with-a-very-long-host-name-and-no-spaces-at-all-0123456789.example.internal";
// Hangul written as escapes: the public repository carries no Korean prose, and this is a long name for measuring.
const KOREAN = "\uc5f0\uad6c\uc2e4 \uc11c\ubc84\uc2e4 \ub450 \ubc88\uc9f8 \uc904 \uc67c\ucabd\uc5d0\uc11c \uc138 \ubc88\uc9f8 \ub799\uc5d0 \uc788\ub294 \uc544\uc8fc \uae34 \uc774\ub984\uc758 \uac1c\ubc1c\uc6a9 \ud638\uc2a4\ud2b8";
const SPACED = "a long host name that has spaces in it and goes on for a while";
// 60 characters with no space or hyphen: the list can only break it inside the word.
const UNBROKEN = "buildmachine0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL";
const NAMES = { long: LATIN, korean: KOREAN, short: "dev", spaced: SPACED, unbroken: UNBROKEN } as const;
type Kind = keyof typeof NAMES;
/** 260px is the narrowest the dock can be dragged to; 390px is a phone. */
const WIDTHS = [260, 390] as const;

async function open(page: Page, kind: Kind, width: number, panel: "git" | "files" | "form" = "git"): Promise<void> {
  await page.setViewportSize({ width: Math.max(width, 390), height: 700 });
  await page.goto(`/?name=${kind}&repo=${kind}&w=${width}&panel=${panel}`);
  await expect(page.getByTestId("harness")).toBeVisible();
}

/** The text box of a trigger against its chevron and its own box. */
async function inside(trigger: Locator): Promise<{ gap: number; box: { x: number; right: number }; clipped: boolean; ellipsis: boolean }> {
  return trigger.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const text = element.querySelector<HTMLElement>("[data-select-name='trigger']")!;
    const chevron = element.querySelector("svg")!;
    const textBox = text.getBoundingClientRect();
    return {
      gap: chevron.getBoundingClientRect().left - textBox.right,
      box: { x: box.left, right: box.right },
      clipped: text.scrollWidth > text.clientWidth,
      // Without this the text box is the right size and the letters still run past it.
      ellipsis: getComputedStyle(text).overflow === "hidden" && getComputedStyle(text).textOverflow === "ellipsis",
    };
  });
}

for (const width of WIDTHS) {
  for (const kind of ["long", "korean", "short"] as const) {
    test(`[TC-PDWEB-454] the host select of the git panel keeps a ${kind} name left of its chevron at ${width}px`, async ({ page }) => {
      await open(page, kind, width);
      const trigger = page.getByTestId("dock-host");
      const measured = await inside(trigger);
      expect(measured.gap, `the text ends ${-measured.gap}px past the chevron`).toBeGreaterThanOrEqual(0);
      expect(await trigger.getAttribute("title")).toBe(NAMES[kind]);
      expect(measured.clipped).toBe(kind !== "short");
      expect(measured.ellipsis, "the name ends in an ellipsis").toBe(true);
      const boxes = await trigger.boundingBox();
      expect(boxes!.x + boxes!.width, "the select stays inside the panel").toBeLessThanOrEqual(width);
    });

    test(`[TC-PDWEB-455] the repository select of the git panel keeps a ${kind} name left of its chevron at ${width}px`, async ({ page }) => {
      await open(page, kind, width);
      const trigger = page.getByTestId("dock-repo");
      const measured = await inside(trigger);
      expect(measured.gap, `the text ends ${-measured.gap}px past the chevron`).toBeGreaterThanOrEqual(0);
      expect(await trigger.getAttribute("title")).toBe(NAMES[kind]);
      expect(measured.clipped).toBe(kind !== "short");
      expect(measured.ellipsis, "the name ends in an ellipsis").toBe(true);
      const box = await trigger.boundingBox();
      expect(box!.x + box!.width, "the select stays inside the panel").toBeLessThanOrEqual(width);
    });
  }

  test(`[TC-PDWEB-458] [TC-PDWEB-459] the header buttons stay inside the panel at ${width}px with long names`, async ({ page }) => {
    await open(page, "long", width);
    for (const id of ["dock-rescan", "dock-remote", "dock-refs", "dock-detach"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box!.x, `${id} starts inside`).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, `${id} ends inside`).toBeLessThanOrEqual(width);
    }
    const doc = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(doc, "nothing pushes the page wider").toBeLessThanOrEqual(Math.max(width, 390));
  });
}

test("[TC-PDWEB-456] the full name is on the trigger as a title", async ({ page }) => {
  await open(page, "long", 260);
  expect(await page.getByTestId("dock-host").getAttribute("title")).toBe(LATIN);
  expect(await page.getByTestId("dock-repo").getAttribute("title")).toBe(LATIN);
  await open(page, "long", 260, "files");
  expect(await page.getByTestId("files-host").getAttribute("title")).toBe(LATIN);
});

test("[TC-PDWEB-457] the open list shows the whole name and stays inside the screen", async ({ page }) => {
  for (const [panel, id] of [["git", "dock-host"], ["git", "dock-repo"], ["files", "files-host"]] as const) {
    await open(page, "long", 260, panel);
    await page.getByTestId(id).click();
    const option = page.getByRole("option").first();
    await expect(option).toContainText(LATIN);
    const box = await option.boundingBox();
    expect(box!.x, `${id} list starts on screen`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `${id} list ends on screen`).toBeLessThanOrEqual(page.viewportSize()!.width);
    const wraps = await option.evaluate((element) => {
      const text = element.querySelector<HTMLElement>("[data-select-name='item']")!;
      return text.scrollWidth <= text.clientWidth && text.getBoundingClientRect().right <= element.getBoundingClientRect().right;
    });
    expect(wraps, `${id}: the full name is not cut off in the list`).toBe(true);
    await page.keyboard.press("Escape");
  }
});

/**
 * The selected option of a list against its own content box and its check mark. The check is
 * absolutely placed in the option's right padding, so a name that does not wrap runs under it and
 * is cut off by the list's edge (`overflow-wrap: break-word` does not lower the list's min-content
 * width, so a word with no break in it kept the name on one line, 453px in a 380px option).
 */
async function inOption(option: Locator) {
  return option.evaluate((element) => {
    const name = element.querySelector<HTMLElement>("[data-select-name='item']")!;
    const check = Array.from(element.children).find((child) => getComputedStyle(child).position === "absolute")!;
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const text = name.getBoundingClientRect();
    const lineHeight = Number.parseFloat(getComputedStyle(name).lineHeight);
    return {
      nameRight: text.right,
      contentRight: box.right - Number.parseFloat(style.paddingRight) - Number.parseFloat(style.borderRightWidth),
      checkLeft: check.getBoundingClientRect().left,
      optionRight: box.right,
      lines: Math.round(text.height / lineHeight),
      nameClipped: name.scrollWidth > name.clientWidth,
      optionClipped: element.scrollWidth > element.clientWidth,
    };
  });
}

for (const width of [390, 1280] as const) {
  for (const kind of ["unbroken", "spaced"] as const) {
    test(`[TC-PDWEB-457] the open list wraps a ${kind} name inside its cell, clear of the check mark, at ${width}px`, async ({ page }) => {
      for (const id of ["dock-host", "dock-repo"]) {
        await open(page, kind, width);
        await page.getByTestId(id).click();
        const option = page.getByRole("option").filter({ hasText: NAMES[kind] });
        await expect(option).toHaveCount(1);
        const m = await inOption(option);
        const numbers = JSON.stringify(m);
        expect(m.nameRight, `${id}: the name ends inside the option's content box ${numbers}`).toBeLessThanOrEqual(m.contentRight + 0.5);
        expect(m.nameRight, `${id}: the name stops before the check mark ${numbers}`).toBeLessThanOrEqual(m.checkLeft);
        expect(m.nameClipped, `${id}: every letter of the name is drawn ${numbers}`).toBe(false);
        expect(m.optionClipped, `${id}: nothing runs past the option ${numbers}`).toBe(false);
        expect(m.optionRight, `${id}: the list ends on screen`).toBeLessThanOrEqual(page.viewportSize()!.width);
        // A phone has no room for either name on one line; this is what the break-all copy did.
        if (width === 390) expect(m.lines, `${id}: the name wraps ${numbers}`).toBeGreaterThanOrEqual(2);
        await page.keyboard.press("Escape");
      }
    });
  }
}

test("the files panel's host select keeps a long name left of its chevron", async ({ page }) => {
  for (const width of WIDTHS) {
    await open(page, "long", width, "files");
    const measured = await inside(page.getByTestId("files-host"));
    expect(measured.gap).toBeGreaterThanOrEqual(0);
    expect(measured.clipped).toBe(true);
  }
});

test("[TC-PDWEB-460] a full-width and an auto-width select in a form column keep a long name inside the column", async ({ page }) => {
  for (const kind of ["long", "korean"] as const) {
    await open(page, kind, 340, "form");
    for (const id of ["form-full", "form-auto"]) {
      const trigger = page.getByTestId(id);
      const measured = await inside(trigger);
      expect(measured.gap, `${id} ${kind}`).toBeGreaterThanOrEqual(0);
      expect(measured.box.right, `${id} ${kind} stays in the column`).toBeLessThanOrEqual(340);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
});
