import { expect, test, type Locator, type Page } from "@playwright/test";
import { ready } from "../helpers/hydration";

// admin storageState (project default). The circled i beside a label: the language field of the
// account page has one on every install. The dialog is the notification target's, with the notifier module.
const HELP = "Pages and the notifications sent to you use this language after you sign in.";
const POINTERS = {
  fine: { viewport: { width: 1280, height: 800 } },
  coarse: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
} as const;

type Box = { x: number; y: number; width: number; height: number };

async function box(target: Locator): Promise<Box> {
  const measured = await target.boundingBox();
  expect(measured, "it is on the screen").not.toBeNull();
  return measured!;
}

const overlaps = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The size of the area around the middle of `target` in which a press lands on it. */
async function pressable(target: Locator): Promise<{ width: number; height: number }> {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const reach = (dx: number, dy: number): number => {
      let steps = 0;
      while (steps < 60 && element.contains(document.elementFromPoint(x + dx * (steps + 0.5), y + dy * (steps + 0.5)))) steps += 1;
      return steps;
    };
    return { width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1) };
  });
}

async function openTargetDialog(page: Page): Promise<Locator> {
  await ready(page, "/admin/settings");
  await expect(page.getByRole("tab", { name: "General" })).toBeVisible();
  const tab = page.getByRole("tab", { name: "Notifications" });
  test.skip((await tab.count()) === 0, "requires the notifier module");
  await tab.click();
  await page.getByTestId("notifier-settings").getByRole("tab", { name: "Targets" }).click();
  await page.getByTestId("notify-targets").getByRole("button", { name: "Add target" }).click();
  const dialog = page.getByRole("dialog", { name: "Add target" });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const pointer of ["fine", "coarse"] as const) {
  test.describe(`${pointer} pointer`, () => {
    test.use(POINTERS[pointer]);

    test(`a hint beside a label opens on a press and covers neither the label nor the field, ${pointer} pointer`, async ({ page }) => {
      await ready(page, "/account");
      const field = page.locator("#account-language");
      const hint = page.getByTestId("account-language").getByRole("button", { name: "Help: Language" });
      const content = page.getByTestId("info-hint-content");
      await hint.scrollIntoViewIfNeeded();

      // The field is named by its label and read with the text, which is not drawn.
      await expect(field).toHaveAccessibleName("Language");
      await expect(field).toHaveAccessibleDescription(HELP);
      await expect(content).toHaveCount(0);

      // The line is as high as the label alone, and the button can still be pressed.
      const label = page.locator('label[for="account-language"]');
      const line = await label.evaluate((element) => element.parentElement!.getBoundingClientRect().height);
      expect(line, "the hint does not push the line apart").toBeLessThanOrEqual((await box(label)).height + 0.5);
      const area = await pressable(hint);
      expect(Math.min(area.width, area.height), "the pressable area").toBeGreaterThanOrEqual(pointer === "coarse" ? 43 : 23);
      if (pointer === "coarse") {
        const drawn = await hint.evaluate((element) => [getComputedStyle(element, "::after").width, getComputedStyle(element, "::after").height].map(parseFloat));
        expect(Math.min(...drawn), "44px around the button").toBeGreaterThanOrEqual(44);
      }

      if (pointer === "coarse") await hint.tap();
      else await hint.click();
      await expect(content).toBeVisible();
      await expect(content).toHaveText(HELP);
      await expect(hint).toHaveAttribute("aria-expanded", "true");
      await page.screenshot({ path: test.info().outputPath(`hint-${pointer}.png`) });
      const shown = await box(content);
      expect(overlaps(shown, await box(label)), "covers the label").toBe(false);
      expect(overlaps(shown, await box(field)), "covers the field").toBe(false);
      const { width } = POINTERS[pointer].viewport;
      expect(shown.x).toBeGreaterThanOrEqual(0);
      expect(shown.x + shown.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      // It stays until it is dismissed: by the button, or by a press elsewhere.
      await page.mouse.move(2, 2);
      await page.waitForTimeout(400);
      await expect(content).toBeVisible();
      if (pointer === "coarse") await hint.tap();
      else await hint.click();
      await expect(content).toHaveCount(0);
    });

    test(`Escape closes a hint and leaves the dialog around it open, ${pointer} pointer`, async ({ page }) => {
      const dialog = await openTargetDialog(page);
      const hint = dialog.getByRole("button", { name: "Help: Language" });
      const content = page.getByTestId("info-hint-content");
      await hint.scrollIntoViewIfNeeded();
      if (pointer === "coarse") await hint.tap();
      else await hint.click();
      await expect(content).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`hint-in-dialog-${pointer}.png`) });
      expect(overlaps(await box(content), await box(dialog.locator("#notify-target-locale"))), "covers the field").toBe(false);

      // A press on the text is not a press outside the dialog.
      const text = await box(content);
      await page.mouse.click(text.x + text.width / 2, text.y + text.height / 2);
      await expect(dialog).toBeVisible();
      if ((await content.count()) === 0) await hint.click();
      await expect(content).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(content).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    });
  });
}

test("the keyboard opens a hint, and pointing at it shows the text only while the pointer is there", async ({ page }) => {
  await ready(page, "/account");
  const hint = page.getByTestId("account-language").getByRole("button", { name: "Help: Language" });
  const content = page.getByTestId("info-hint-content");
  await hint.scrollIntoViewIfNeeded();

  await hint.hover();
  await expect(content).toHaveText(HELP);
  await page.mouse.move(2, 2);
  await expect(content).toHaveCount(0);

  // The hint is the stop before its field.
  await page.locator("#account-language").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(hint).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(content).toBeVisible();
  await expect(hint).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(content).toHaveCount(0);
  await expect(hint).toBeFocused();
});

test("a hint that is given the focus without the keyboard does not open by itself", async ({ page }) => {
  // A dialog gives the focus to its first control when the one that had it goes away.
  await ready(page, "/account");
  const hint = page.getByTestId("account-language").getByRole("button", { name: "Help: Language" });
  await hint.scrollIntoViewIfNeeded();
  // A press with the mouse first: the browser then knows that the keyboard is not in use.
  await page.getByRole("button", { name: "Profile", exact: true }).click();
  await hint.evaluate((element: HTMLElement) => element.focus());
  await expect(hint).toBeFocused();
  await page.waitForTimeout(600);
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
});

test("a one-line title beside a hint is cut and does not widen its dialog at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page, "/admin/users");
  await page.getByRole("button", { name: "Add user" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // The row docs/DESIGN.md ("Explanations") puts in a dialog's header, with a title longer than the screen.
  const widths = await dialog.evaluate((element) => {
    const header = element.querySelector<HTMLElement>('[data-slot="dialog-header"]')!;
    const row = document.createElement("div");
    row.className = "flex min-w-0 items-center gap-1 pe-8";
    row.innerHTML = '<h2 class="min-w-0 truncate">A title that is a good deal longer than a narrow phone</h2><span class="size-6 shrink-0"></span>';
    header.replaceChildren(row);
    const title = row.querySelector("h2")!;
    return { dialog: [element.scrollWidth, element.clientWidth], cut: title.scrollWidth > title.clientWidth };
  });
  expect(widths.cut, "the title is cut").toBe(true);
  expect(widths.dialog[0], "the dialog does not scroll sideways").toBeLessThanOrEqual(widths.dialog[1]);
});
