import { expect, test, type Locator } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };

async function checkRow(row: Locator, width: number, touch: boolean): Promise<void> {
  const broken = (): Promise<string[]> => row.evaluate((element, min) => {
    const box = element.getBoundingClientRect();
    let right = box.left;
    const errors: string[] = [];
    for (const button of element.querySelectorAll<HTMLElement>("button, a")) {
      const rect = button.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.left < right - 0.5 || rect.right > box.right + 0.5 || rect.width < min || rect.height < min) {
        errors.push(button.dataset.testid ?? button.outerHTML.slice(0, 80));
      }
      right = rect.right;
    }
    if (element.scrollWidth > element.clientWidth) errors.push(`overflow by ${element.scrollWidth - element.clientWidth}`);
    return errors;
  }, touch ? 44 : 32);
  await expect.poll(broken, { message: `controls at ${width}px` }).toEqual([]);
}

for (const [lang, copy] of [["en", en.conversationNav], ["ko", ko.conversationNav]] as const) {
  for (const device of ["desktop", "tablet", "phone"] as const) {
    test.describe(`${device} ${lang}`, () => {
      test.use({ hasTouch: device !== "desktop" });
      test("[TC-PDCOORD-215] [TC-PDCOORD-229] the terminal header opens AI chat and the list still links to notes", async ({ page }) => {
        const phone = device === "phone";
        const row = page.getByTestId(phone ? "phone-terminal-head" : "terminal-toolbar");
        const link = row.getByRole("link", { name: copy.title });
        await page.goto(phone ? `/?part=head&lang=${lang}&actions&fit` : `/?part=toolbar&lang=${lang}`);
        await expect(link).toHaveAttribute("href", "/terminals/conversations");
        await expect(link).toHaveAttribute("title", copy.title);
        for (const width of phone ? [320, 390, 480] : [544, 576, 640, 690, 730, 820, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          await expect(link).toBeVisible();
          await checkRow(row, width, device !== "desktop");
          if (phone) {
            await expect(row.getByTestId("phone-toggle-files")).toBeVisible();
            await expect(row.getByTestId("phone-size-take")).toBeVisible();
            expect((await row.getByTestId("phone-session-name").boundingBox())!.width).toBeGreaterThanOrEqual(63.5);
          }
          if (process.env.SHOTS) await row.screenshot({ path: `${process.env.SHOTS}/${device}-${lang}-${width}.png` });
        }
        if (phone) {
          await page.setViewportSize({ width: 390, height: 844 });
          await page.goto(`/?part=head&lang=${lang}&actions`);
          await checkRow(row, 390, true);
          if (process.env.SHOTS) await row.screenshot({ path: `${process.env.SHOTS}/phone-${lang}-390-default.png` });
        }
        await expect(link.getByText(copy.title)).toBeVisible();
        await link.click();
        await expect(page).toHaveURL(/\/terminals\/conversations$/);
        await page.goto(`/?part=${phone ? "head" : "list"}&lang=${lang}`);
        if (phone) await page.getByTestId("phone-session-button").click();
        await expect(page.getByTestId("all-notes-link")).toHaveAttribute("href", "/terminals/notes");
      });
    });
  }
}

// The row under the list, the notes page and the chat page are one place with one name.
for (const [lang, copy] of [["en", en.conversationNav], ["ko", ko.conversationNav]] as const) {
  test(`[TC-PDCOORD-232] the list's row and the phone sheet's row are named as the chat page ${lang}`, async ({ page }) => {
    const row = page.getByTestId("all-notes-link");
    for (const part of ["list", "head"]) {
      await page.setViewportSize(part === "head" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
      await page.goto(`/?part=${part}&lang=${lang}`);
      if (part === "head") await page.getByTestId("phone-session-button").click();
      await expect(row).toHaveText(copy.title);
      await expect(row).toHaveAttribute("href", "/terminals/notes");
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/row-${part}-${lang}.png` });
    }
  });

  for (const width of [1440, 390]) {
    test(`[TC-PDCOORD-233] the notes page is headed and titled as chat at ${width}px ${lang}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      for (const [view, query] of [["pairs", ""], ["recent", "&view=history"]] as const) {
        await page.goto(`/?part=page&lang=${lang}${query}`);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.title, { useInnerText: true });
        await expect(page).toHaveTitle(`${copy.title} · PDMux`);
        await expect(page.getByRole("link", { name: copy.ai, exact: true })).toBeVisible();
        await expect(page.getByRole("link", { name: copy.notes, exact: true })).toBeVisible();
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/page-${view}-${lang}-${width}.png` });
      }
    });
  }
}
