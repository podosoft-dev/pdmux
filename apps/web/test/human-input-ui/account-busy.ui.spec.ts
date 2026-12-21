import { expect, test } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { failedRun, open, refused, serve } from "./run";

/** A failed run that cannot go on now because another run works with the AI account of its session. */

const CATALOGS = { en: english, ko: korean } as const;
const LOOKS = [{ lang: "ko", width: 390, height: 844 }, { lang: "en", width: 1440, height: 900 }] as const;
const BUSY = { revision: 4, nodeId: "pick", reason: "ACCOUNT_BUSY" };

for (const { lang, width, height } of LOOKS) {
  const errors = CATALOGS[lang].workflows.errors;

  for (const way of ["retry", "skip"] as const) {
    test(`[TC-PDWEB-555] a ${way} says that the account is in use, and not that the session is, ${width} ${lang}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const posted = await serve(page, { run: failedRun() }, () => refused("SESSION_TAKEN", BUSY));
      await open(page, `lang=${lang}`);
      await page.getByTestId(`workflow-step-${way}`).click();
      await page.getByTestId(`workflow-step-${way}-confirm-confirm`).click();
      const said = page.locator("[data-sonner-toast]");
      await expect(said).toContainText(errors.SESSION_TAKEN_ACCOUNT_BUSY);
      await expect(page.getByText(errors.SESSION_TAKEN, { exact: true })).toHaveCount(0);
      expect(posted.map((one) => one.path)).toEqual([`/api/workflows/runs/run-1/steps/step-second/${way}`]);
      // All of the sentence is on the screen, once the toast has come to rest.
      await expect.poll(async () => {
        const box = (await said.boundingBox())!;
        return [box.x >= 0, box.x + box.width <= width, box.y >= 0, box.y + box.height <= height];
      }).toEqual([true, true, true, true]);
      await shot(page, `account-busy-${way}-${width}-${lang}`);
    });
  }

  test(`[TC-PDWEB-555] a continue says it in its dialog, ${width} ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await serve(page, { run: failedRun() }, () => refused("SESSION_TAKEN", BUSY));
    await open(page, `lang=${lang}`);
    await page.getByTestId("workflow-step-continue").click();
    await page.getByTestId("workflow-step-continue-confirm-confirm").click();
    const dialog = page.getByTestId("workflow-step-continue-confirm");
    await expect(dialog.getByRole("alert")).toContainText(errors.SESSION_TAKEN_ACCOUNT_BUSY);
    expect(await clipped(page)).toEqual([]);
    await shot(page, `account-busy-continue-${width}-${lang}`);
  });
}

test("[TC-PDWEB-555] a session somebody else took is still said to be taken", async ({ page }) => {
  await serve(page, { run: failedRun() }, () => refused("SESSION_TAKEN", { ...BUSY, reason: "SESSION_LEASED" }));
  await open(page, "lang=en");
  await page.getByTestId("workflow-step-retry").click();
  await page.getByTestId("workflow-step-retry-confirm-confirm").click();
  await expect(page.locator("[data-sonner-toast]")).toContainText(english.workflows.errors.SESSION_TAKEN);
});
