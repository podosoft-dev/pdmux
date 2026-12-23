import { expect, test } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { choose, save } from "./issue-editor.fixture";
import { clipped, shot } from "./looks";

for (const [lang, width, copy] of [["ko", 320, ko.workflows], ["ko", 1280, ko.workflows], ["en", 1280, en.workflows]] as const) {
  test(`[TC-PDWEB-582] ${lang} at ${width} localizes new input labels and defaults while preserving their values`, async ({ page }) => {
    await page.setViewportSize({ width, height: 810 });
    await page.goto(`/?part=all-settings&bare=1&lang=${lang}`);
    await page.getByTestId("workflow-input-add").click();
    const label = page.locator("#input-label-0");
    await expect(label).toHaveValue(copy.settings.newInputLabel.replace("{number}", "1"));
    await choose(page, "input-type-0", copy.settings.inputTypes.boolean);
    const choice = page.locator("#input-default-0");
    await expect(choice).toHaveText(copy.settings.inputUnset);
    await choice.scrollIntoViewIfNeeded();
    expect(await clipped(page, '[data-testid="workflow-settings-inputs"]')).toEqual([]);
    const box = (await choice.boundingBox())!;
    expect(box.width).toBeGreaterThan(44);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await choice.click();
    await expect(page.getByRole("option")).toHaveText([copy.settings.inputUnset, copy.run.yes, copy.run.no]);
    await shot(page, `workflow-input-${lang}-${width}`);
    await page.keyboard.press("Escape");
    await label.fill("Deploy to staging");
    for (const [word, value] of [[copy.run.yes, true], [copy.run.no, false], [copy.settings.inputUnset, undefined]] as const) {
      await choose(page, "input-default-0", word);
      await expect(choice).toHaveText(word);
      expect((await save(page)).inputs).toStrictEqual([
        { key: "input1", label: "Deploy to staging", type: "boolean", ...(value === undefined ? {} : { default: value }) },
      ]);
    }
  });
}
