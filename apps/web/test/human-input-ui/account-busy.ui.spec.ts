import { expect, test, type Locator, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { failedRun, open, refused, serve } from "./run";

/** A failed run that cannot go on now because another run works with the AI account of its session. */

const CATALOGS = { en: english, ko: korean } as const;
const LOOKS = [{ lang: "ko", width: 390, height: 844 }, { lang: "en", width: 1440, height: 900 }] as const;
const BUSY = { revision: 4, nodeId: "pick", reason: "ACCOUNT_BUSY" };
const HOLDER = "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";

/** The alert and both actions fit in the sheet, with nothing between a finger and either button. */
async function fits(page: Page, dialog: Locator, label: string): Promise<void> {
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  const measured = await dialog.evaluate((panel) => {
    const alert = panel.querySelector<HTMLElement>('[role="alert"]')!;
    const box = alert.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const actions = [...panel.querySelectorAll("[data-pdmux-popup-button]")].map((button) => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width, reached: button.contains(hit) };
    });
    return {
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio, touch: matchMedia("(pointer: coarse)").matches,
      inside: box.top >= Math.max(0, bounds.top) && box.left >= bounds.left && box.right <= Math.min(innerWidth, bounds.right) &&
        box.width > 0 && box.height > 0 && alert.scrollWidth <= alert.clientWidth + 1 && alert.scrollHeight <= alert.clientHeight + 1,
      top: box.top, bottom: box.bottom, actions,
    };
  });
  if (process.env.SHOTS) console.log(label, JSON.stringify(measured));
  expect(measured.inside).toBe(true);
  expect(measured.actions).toHaveLength(2);
  for (const action of measured.actions) {
    expect(action.top).toBeGreaterThanOrEqual(measured.bottom);
    expect(action.bottom).toBeLessThanOrEqual(measured.height);
    expect(action.reached).toBe(true);
    if (measured.touch) expect(Math.min(action.height, action.width)).toBeGreaterThanOrEqual(44);
  }
}

for (const { lang, width, height } of LOOKS) {
  const errors = CATALOGS[lang].workflows.errors;

  for (const way of ["retry", "skip"] as const) {
    test(`[TC-PDWEB-555] a ${way} says that the account is in use, and not that the session is, ${width} ${lang}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const posted = await serve(page, { run: failedRun() }, () => refused("SESSION_TAKEN", BUSY));
      await open(page, `lang=${lang}`);
      await page.getByTestId(`workflow-step-${way}`).click();
      await page.getByTestId(`workflow-step-${way}-confirm-confirm`).click();
      const dialog = page.getByTestId(`workflow-step-${way}-confirm`);
      const said = dialog.getByRole("alert");
      await expect(said).toContainText(errors.SESSION_TAKEN_ACCOUNT_BUSY);
      await expect(page.getByText(errors.SESSION_TAKEN, { exact: true })).toHaveCount(0);
      expect(posted.map((one) => one.path)).toEqual([`/api/workflows/runs/run-1/steps/step-second/${way}`]);
      await fits(page, dialog, `account-busy-${way}-${width}-${lang}`);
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
  await expect(page.getByTestId("workflow-step-retry-confirm").getByRole("alert")).toContainText(english.workflows.errors.SESSION_TAKEN);
});

test.describe("a refusal stays above the actions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const way of ["retry", "skip"] as const) {
    test(`[TC-PDWEB-566] ${way} keeps the blocking run link, updates the revision and clears old refusals`, async ({ page }) => {
      const state = { run: failedRun() };
      const posted = await serve(page, state, () => {
        if (posted.length === 1) return refused("RUN_LIMIT_REACHED", { revision: 4, maxRuns: 1, runs: [{ runId: HOLDER, status: "running", createdAt: "2026-12-16T00:03:00.000Z" }] });
        if (posted.length === 2) {
          state.run = failedRun({ revision: 5 });
          return refused("RUN_REVISION_CHANGED", { revision: 5 });
        }
        return refused("SESSION_TAKEN", BUSY);
      });
      await open(page, "lang=en");
      const ask = page.getByTestId(`workflow-step-${way}`);
      const dialog = page.getByTestId(`workflow-step-${way}-confirm`);
      const confirm = page.getByTestId(`workflow-step-${way}-confirm-confirm`);
      await ask.click();
      await confirm.click();
      const alert = dialog.getByRole("alert");
      await expect(alert).toContainText(english.workflows.errors.RUN_LIMIT_REACHED);
      await expect(alert.getByRole("link")).toHaveAttribute("href", `/workflows/runs/${HOLDER}`);
      await fits(page, dialog, `held-${way}-390-en`);
      await shot(page, `held-${way}-390-en`);
      await confirm.click();
      await expect(alert).toContainText(english.workflows.errors.RUN_REVISION_CHANGED);
      await expect(alert.getByRole("link")).toHaveCount(0);
      await confirm.click();
      await expect(alert).toContainText(english.workflows.errors.SESSION_TAKEN_ACCOUNT_BUSY);
      expect(posted.map((one) => one.body.revision)).toEqual([4, 4, 5]);
      await fits(page, dialog, `busy-${way}-390-en`);
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await shot(page, `busy-${way}-390-en-dark`);
      await dialog.locator('[data-pdmux-popup-button="cancel"]').click();
      await ask.click();
      await expect(dialog).toBeVisible();
      await expect(alert).toHaveCount(0);
    });
  }
});
