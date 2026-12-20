import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

/** The circled i and its text in a page, a dialog, a sheet and a menu, with a mouse, the keyboard and a finger. */
const hint = (page: Page): Locator => page.getByTestId("info-hint-content");
const win = (page: Page): Locator => page.getByTestId("window");
const i = (page: Page, name: string): Locator => page.getByRole("button", { name: `Help: ${name}` });
const item = (page: Page): Locator => win(page).getByRole("menuitem", { name: "Help: Wake it when a note arrives" });
const FINGER = { hasTouch: true, isMobile: true } as const;

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function open(page: Page, part: string): Promise<void> {
  await page.goto(`/?part=${part}`);
  await page.getByTestId("open").click();
  await expect(win(page)).toBeVisible();
  // Past the opening animation: a box is measured where it rests.
  await page.waitForTimeout(250);
}

/** The text is whole, inside the window by the distance the hint keeps from its edges. */
async function whole(page: Page): Promise<void> {
  await page.waitForTimeout(200);
  const view = page.viewportSize()!;
  const box = (await hint(page).boundingBox())!;
  expect(box.x, "left").toBeGreaterThanOrEqual(7.5);
  expect(box.y, "top").toBeGreaterThanOrEqual(7.5);
  expect(box.x + box.width, "right").toBeLessThanOrEqual(view.width - 7.5);
  expect(box.y + box.height, "bottom").toBeLessThanOrEqual(view.height - 7.5);
  expect(await hint(page).evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
}

// The dialog gives the focus of a control that went away to its first control, which is the hint: it gets the focus and stays shut.
for (const [what, leave] of [
  ["a button that its own press takes away", (page: Page) => page.getByTestId("clear").click()],
  ["a button that an upload takes away when it ends", async (page: Page) => {
    await page.getByTestId("pause").click();
    await expect(page.getByTestId("pause")).toBeFocused();
    await page.evaluate(() => window.dispatchEvent(new Event("upload-done")));
    await expect(page.getByTestId("pause")).toHaveCount(0);
  }],
] as const) {
  test(`[TC-PDWEB-504] ${what} does not open the text of the title, and the next click arrives`, async ({ page }) => {
    await open(page, "leaves");
    await leave(page);
    await expect(i(page, "Transfers")).toBeFocused();
    // Longer than any delay a hint opens with.
    await page.waitForTimeout(500);
    await expect.soft(hint(page)).toHaveCount(0);
    await page.getByTestId("history").click({ timeout: 3_000 });
    await expect(page.getByTestId("done")).toContainText("history");
    await expect(win(page)).toBeVisible();
  });
}

test("[TC-PDWEB-504] after a click the hint still opens by Tab, Enter, Space and the pointer, and Escape takes the text and not the dialog", async ({ page }) => {
  await open(page, "leaves");
  await page.getByTestId("history").click();
  await page.keyboard.press("Shift+Tab");
  await expect(i(page, "Transfers")).toBeFocused();
  for (const key of ["Tab", "Enter", "Space"]) {
    // Shift+Tab has opened it already.
    if (key !== "Tab") await page.keyboard.press(key);
    await expect(hint(page), key).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hint(page), key).toHaveCount(0);
    await expect(win(page), key).toBeVisible();
    await expect(i(page, "Transfers"), key).toBeFocused();
  }
  await page.getByTestId("history").focus();
  await i(page, "Transfers").hover();
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hint(page)).toHaveCount(0);
  await expect(win(page)).toBeVisible();
});

for (const part of ["dialog", "sheet"] as const) {
  test(`[TC-PDWEB-504] in a ${part} the text opens and closes by itself, with a mouse and with the keyboard`, async ({ page }) => {
    await open(page, part);
    // The window opens on its first field, not on the hint beside its title or its label.
    await expect(page.locator("#folder")).toBeFocused();
    await expect(hint(page)).toHaveCount(0);
    const title = i(page, "Rename the session");

    await title.click();
    await expect(hint(page)).toContainText("The name everyone");
    await whole(page);
    await shot(page, `${part}-title`);
    await page.keyboard.press("Escape");
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();

    await title.click();
    await expect(hint(page)).toBeVisible();
    await page.mouse.click(4, 4);
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();

    // By the keyboard: the focus shows it, Escape puts it away and the focus stays.
    await page.locator("#folder").focus();
    await page.keyboard.press("Shift+Tab");
    await expect(i(page, "Folder")).toBeFocused();
    await expect(hint(page)).toContainText("The program starts in this folder.");
    await page.keyboard.press("Enter");
    await expect(hint(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();
    await expect(i(page, "Folder")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(win(page)).toHaveCount(0);
  });

  test(`[TC-PDWEB-512] a ${part} and its field are read with what their hints explain`, async ({ page }) => {
    await open(page, part);
    const dialog = page.getByRole("dialog", { name: "Rename the session", exact: true });
    await expect(dialog).toHaveAccessibleDescription("The name everyone who opens this host sees. The programs in the session go on running.");
    await expect(page.getByRole("textbox", { name: "Folder", exact: true })).toHaveAccessibleDescription("The program starts in this folder. A folder that is not there is made first.");
    // Only for a screen reader: nothing of it is drawn.
    expect((await page.locator("#folder-help").boundingBox())!.width).toBeLessThanOrEqual(1);
  });
}

test("[TC-PDWEB-512] the text kept for a screen reader scrolls with its field and makes no page longer", async ({ page }) => {
  await page.goto("/?part=scroll");
  await expect(page.locator("#folder")).toBeAttached();
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  const offset = (): Promise<number> => page.evaluate(() => document.querySelector("#folder-help")!.getBoundingClientRect().top - document.querySelector("#folder")!.getBoundingClientRect().top);
  const before = await offset();
  await page.getByTestId("box").evaluate((box) => box.scrollTo({ top: 400 }));
  expect(Math.abs((await offset()) - before)).toBeLessThan(1);
});

test("[TC-PDWEB-504] a text shown by the pointer goes with Escape, can be pointed at, and stays until the pointer leaves", async ({ page }) => {
  await page.goto("/?part=page");
  const title = i(page, "Session names");
  const at = async (where: Locator): Promise<[number, number]> => {
    const box = (await where.boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  await title.hover();
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hint(page)).toHaveCount(0);
  await page.mouse.move(600, 600);
  await title.hover();
  await expect(hint(page)).toBeVisible();
  await page.mouse.move(...(await at(hint(page))), { steps: 12 });
  await page.waitForTimeout(800);
  await expect(hint(page)).toBeVisible();
  await page.mouse.move(600, 600, { steps: 12 });
  await expect(hint(page)).toHaveCount(0);
});

test("[TC-PDWEB-504] texts of one anchor are paragraphs of one hint, and the box it stands in does not cut it", async ({ page }) => {
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 600 });
    await page.goto("/?part=page");
    await i(page, "Session names").click();
    await whole(page);
    const rows = await hint(page).locator("span.block").evaluateAll((all) => all.map((one) => [one.textContent, one.getBoundingClientRect().top, one.getBoundingClientRect().bottom] as const));
    expect(rows.map(([text]) => text)).toEqual(["The name everyone who opens this host sees. The programs in the session go on running.", "The program starts in this folder. A folder that is not there is made first."]);
    expect(rows[1]![1]).toBeGreaterThan(rows[0]![2]);
  }
});

test("[TC-PDWEB-513] at 320px a title and a field keep their place beside the circled i", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto("/?part=page");
  await shot(page, "page-320");
  const tops = await page.evaluate(() => ["#folder", "#branch"].map((id) => document.querySelector(id)!.getBoundingClientRect().top));
  expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(1);
  const [title, button, box] = await Promise.all([page.locator("h2").boundingBox(), i(page, "Session names").boundingBox(), page.getByTestId("box").boundingBox()]);
  expect(button!.x).toBeGreaterThanOrEqual(title!.x + title!.width);
  expect(button!.x + button!.width).toBeLessThanOrEqual(box!.x + box!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("[TC-PDWEB-504] in a menu the circled i is an item: the arrow keys reach it and the menu stays", async ({ page }) => {
  await page.goto("/?part=menu");
  await page.getByTestId("open").focus();
  await page.keyboard.press("Enter");
  await expect(win(page)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("wake")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item(page)).toBeFocused();
  // Walking past it draws nothing over the menu.
  await page.waitForTimeout(400);
  await expect(hint(page)).toHaveCount(0);
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(hint(page)).toContainText("Other sessions can then make this one work.");
    await expect(hint(page)).toContainText("Allow automated input first.");
    await expect(win(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();
    await expect(item(page)).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(hint(page)).toHaveCount(0);
  await expect(page.getByTestId("end")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(win(page)).toHaveCount(0);
  await expect(page.getByTestId("open")).toBeFocused();
  await expect(page.getByTestId("done")).toHaveText("");
});

test("[TC-PDWEB-504] in a menu the mouse shows the text, a click keeps it, and a click elsewhere takes only the text away", async ({ page }) => {
  await open(page, "menu");
  await item(page).hover();
  await expect(hint(page)).toBeVisible();
  await whole(page);
  // It lies beside the menu, not over its items.
  const [text, menu] = await Promise.all([hint(page).boundingBox(), win(page).boundingBox()]);
  expect(text!.x + text!.width).toBeLessThanOrEqual(menu!.x);
  // The pointer goes over the row to the text.
  await page.mouse.move(text!.x + text!.width / 2, text!.y + text!.height / 2, { steps: 20 });
  await page.waitForTimeout(800);
  await expect(hint(page)).toBeVisible();
  await page.mouse.move(menu!.x + 60, menu!.y + menu!.height - 12, { steps: 20 });
  await expect(hint(page)).toHaveCount(0);

  await item(page).click();
  await page.mouse.move(menu!.x + 60, menu!.y + menu!.height - 12, { steps: 10 });
  await page.waitForTimeout(500);
  await expect(hint(page)).toBeVisible();
  await page.getByTestId("end").click();
  await expect(hint(page)).toHaveCount(0);
  await expect(win(page)).toBeVisible();
  await expect(page.getByTestId("done")).toHaveText("");

  await item(page).click();
  await expect(hint(page)).toBeVisible();
  await page.mouse.click(40, 500);
  await expect(hint(page)).toHaveCount(0);
  await expect(win(page)).toBeVisible();
  // Pressed again it closes what it opened.
  await item(page).click();
  await expect(hint(page)).toBeVisible();
  await item(page).click();
  await expect(hint(page)).toHaveCount(0);

  // Nothing of that is left over: the next press on an item is that item's.
  await page.getByTestId("end").click();
  await expect(page.getByTestId("done")).toHaveText("end");
  await expect(win(page)).toHaveCount(0);
});

test("[TC-PDWEB-512] an item of a menu is read with what its hint explains", async ({ page }) => {
  await open(page, "menu");
  const wake = win(page).getByRole("menuitemcheckbox", { name: "Wake it when a note arrives", exact: true });
  await expect(wake).toHaveAccessibleDescription("Other sessions can then make this one work. Allow automated input first.");
  // A menu's children are its items, and groups of them.
  expect(await win(page).evaluate((menu) => [...menu.children].map((one) => one.getAttribute("role")))).toEqual(["menuitem", "none", "menuitem", "menuitem"]);
});

test.describe("with a finger", () => {
  for (const part of ["dialog", "sheet"] as const) {
    test(`[TC-PDWEB-504] a tap opens the text in a ${part}, and a tap outside or Escape takes only the text away`, async ({ browser }) => {
      const page = await (await browser.newContext({ ...FINGER, viewport: { width: 390, height: 844 } })).newPage();
      await page.goto(`/?part=${part}`);
      await page.getByTestId("open").tap();
      await expect(win(page)).toBeVisible();
      await page.waitForTimeout(250);
      await expect(hint(page)).toHaveCount(0);
      const title = i(page, "Rename the session");
      await title.tap();
      await expect(hint(page)).toBeVisible();
      await whole(page);
      await shot(page, `${part}-title-finger`);
      await page.touchscreen.tap(8, 836);
      await expect(hint(page)).toHaveCount(0);
      await expect(win(page)).toBeVisible();
      await title.tap();
      await expect(hint(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(hint(page)).toHaveCount(0);
      await expect(win(page)).toBeVisible();
      await expect(title).toBeFocused();
      await page.context().close();
    });
  }

  test("[TC-PDWEB-504] a tap opens the text in a menu, and a tap beside it ends no session", async ({ browser }) => {
    const page = await (await browser.newContext({ ...FINGER, viewport: { width: 320, height: 568 } })).newPage();
    await page.goto("/?part=menu");
    await page.getByTestId("open").tap();
    await expect(win(page)).toBeVisible();
    await page.waitForTimeout(250);
    await item(page).tap();
    await expect(hint(page)).toBeVisible();
    await whole(page);
    await shot(page, "menu-finger-320");
    await page.getByText("Rename", { exact: true }).tap();
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();
    await expect(page.getByTestId("done")).toHaveText("");
    await item(page).tap();
    await expect(hint(page)).toBeVisible();
    await page.touchscreen.tap(20, 540);
    await expect(hint(page)).toHaveCount(0);
    await expect(win(page)).toBeVisible();
    await page.getByTestId("end").tap();
    await expect(page.getByTestId("done")).toHaveText("end");
    await page.context().close();
  });

  for (const part of ["dialog", "sheet"] as const) {
    test(`[TC-PDWEB-513] at 320px a ${part} with a long title keeps its width, and the circled i beside Close`, async ({ browser }) => {
      const page = await (await browser.newContext({ ...FINGER, viewport: { width: 320, height: 568 } })).newPage();
      const name = "Display names and tags of every session on this host";
      await page.goto(`/?part=${part}&title=${encodeURIComponent(name)}`);
      await page.getByTestId("open").tap();
      await expect(win(page)).toBeVisible();
      await page.waitForTimeout(250);
      // The title has no room here and gives way: without that the rest says nothing.
      expect.soft(await page.getByRole("heading", { name }).evaluate((element) => element.scrollWidth - element.clientWidth), "the title is cut").toBeGreaterThan(0);
      expect.soft(await win(page).evaluate((element) => element.scrollWidth - element.clientWidth), "wider than its window").toBeLessThanOrEqual(0);
      const frame = (await win(page).boundingBox())!;
      const field = (await page.locator("#branch").boundingBox())!;
      expect.soft(field.x + field.width, "the field ends inside the window").toBeLessThanOrEqual(frame.x + frame.width - 8);
      const help = (await i(page, name).boundingBox())!;
      const close = (await win(page).getByRole("button", { name: "Close" }).first().boundingBox())!;
      expect.soft(help.x + help.width, "the circled i ends before Close").toBeLessThanOrEqual(close.x + 1);
      await shot(page, `${part}-long-title`);
      await page.context().close();
    });
  }

  test("[TC-PDWEB-513] every circled i and every item beside one is 44px for a finger, at 320px too", async ({ browser }) => {
    const page = await (await browser.newContext({ ...FINGER, viewport: { width: 320, height: 568 } })).newPage();
    for (const part of ["page", "dialog", "menu"]) {
      await page.goto(`/?part=${part}`);
      if (part !== "page") await page.getByTestId("open").tap();
      await page.waitForTimeout(250);
      const targets = page.locator("[data-testid='info-hint'], [data-testid='wake']");
      expect(await targets.count()).toBeGreaterThan(0);
      for (const target of await targets.all()) {
        const box = (await target.boundingBox())!;
        expect(Math.min(box.width, box.height), part).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width, part).toBeLessThanOrEqual(320);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth), part).toBe(320);
      await shot(page, `finger-320-${part}`);
    }
    await page.context().close();
  });
});
