import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { everyKind, serve } from "./server";

/** The organization's limit of runs one owner may have at once, in the fleet settings. */
type Text = { label: string };
interface Words { dash: { helpFor: string; fleet: { error: { range: string }; group: { workflows: { title: string; blurb: string } }; field: { workflowRunsPerOwner: Text } } } }
const words = (lang: string): Words => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;

for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDAUTO-741] the limit of one person's runs is shown and changed, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const server = await serve(page, everyKind());
      await page.goto(`/?part=fleet&lang=${lang}`);
      await page.getByTestId("fleet-tab-limits").click();
      const { helpFor, fleet } = words(lang).dash;
      const card = page.getByTestId("fleet-group-workflows");
      const field = card.getByLabel(fleet.field.workflowRunsPerOwner.label, { exact: true });
      const save = page.getByTestId("fleet-save");
      await expect(field).toHaveValue("5");
      await expect(page.getByTestId("fleet-bounds-workflowRunsPerOwner")).toContainText("50");
      for (const outside of ["0", "51"]) {
        await field.fill(outside);
        await expect(page.getByTestId("fleet-error-workflowRunsPerOwner")).toHaveText(fleet.error.range.replace("{min}", "1").replace("{max}", "50"));
        await expect(save).toBeDisabled();
      }
      await field.fill("12");
      await expect(page.getByTestId("fleet-error-workflowRunsPerOwner")).toHaveCount(0);
      await card.getByRole("button", { name: helpFor.replace("{topic}", fleet.group.workflows.title), exact: true }).click();
      await expect(page.getByTestId("info-hint-content")).toHaveText(fleet.group.workflows.blurb);
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `run-limit-${size}-${lang}.png`) });
      }
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `run-limit-field-${size}-${lang}.png`) });
      expect(await card.evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
      await save.click();
      await expect.poll(() => server.writes.map((write) => write.body)).toEqual([{ workflowRunsPerOwner: 12 }]);
      await expect(field).toHaveValue("12");
      await expect(save).toBeDisabled();
    });
  }
}

test("[TC-PDAUTO-741] a member sees the limit and cannot change it", async ({ page }) => {
  await serve(page, everyKind());
  await page.goto("/?part=fleet&member");
  await page.getByTestId("fleet-tab-limits").click();
  await expect(page.getByTestId("fleet-field-workflowRunsPerOwner")).toBeDisabled();
});
