import { expect, test, type Locator } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { failedRun, HOST, open, refused, serve, SESSION, typedSince, TYPED_AGAIN_AT, TYPED_AT } from "./run";

const CATALOGS = { en: english, ko: korean } as const;
const CONTINUE = "/api/workflows/runs/run-1/continue";
const made = { status: 202, json: { run: { id: "run-2" } } };

/** How much of `element` is below or above what its scroll area shows; 0 when all of it can be read. */
const hidden = (element: Locator): Promise<number> => element.evaluate((node) => {
  const area = node.closest<HTMLElement>('[data-testid="workflow-step-continue-confirm-details"]')!.getBoundingClientRect();
  const box = node.getBoundingClientRect();
  return Math.max(0, Math.round(box.bottom - area.bottom), Math.round(area.top - box.top));
});

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDAUTO-241] the continue dialog names the session a person typed into, and the request names what was read, ${size.name} ${lang}`, async ({ page }) => {
      const words = CATALOGS[lang].workflows.runView;
      await page.setViewportSize(size);
      // The page was open before the person typed: the dialog must not go by what it read then.
      const state = { run: failedRun() };
      const posted = await serve(page, state, () => made);
      await open(page, `lang=${lang}`);
      await page.getByTestId("workflow-step-continue").waitFor();
      state.run = failedRun({ typedSinceEnd: [typedSince({ source: "keys" })] });
      await page.getByTestId("workflow-step-continue").click();
      const dialog = page.getByTestId("workflow-step-continue-confirm");
      await expect(dialog.getByTestId("workflow-run-typed-session")).toHaveCount(1);
      await expect(dialog).toContainText(words.typedSinceEnd.title.replace("{session}", SESSION).replace("{host}", HOST));
      await expect(dialog.locator("time")).toHaveAttribute("datetime", TYPED_AT);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      expect(posted).toEqual([]);
      expect(await clipped(page)).toEqual([]);
      // The answer rests on it, so none of it is below the edge of a scroll area: who, how, when, and what going on does.
      expect(await hidden(dialog.getByTestId("workflow-run-typed-since"))).toBe(0);
      expect(await hidden(dialog.getByTestId("workflow-step-continue-summary"))).toBe(0);
      const button = (await page.getByTestId("workflow-step-continue-confirm-confirm").boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual(size.height);
      await shot(page, `continue-${size.name}-${lang}`);
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await shot(page, `continue-${size.name}-${lang}-dark`);
      await page.getByTestId("workflow-step-continue-confirm-confirm").click();
      await expect(dialog).toHaveCount(0);
      expect(posted).toEqual([{ path: CONTINUE, body: { nodeId: "second", confirm: true, typed: [{ nodeId: "pick", seen: TYPED_AT }] } }]);
    });
  }
}

test("[TC-PDAUTO-241] refused for typing the page did not know of, the dialog stays and asks about what the refusal names", async ({ page }) => {
  const state = { run: failedRun() };
  // The run's own list stays empty: the session is one the run had let go of.
  const posted = await serve(page, state, (_path, body) => (body.typed === undefined ? refused("LEASE_INTERVENED", { nodeId: "pick", typed: [typedSince({ source: "prompt" }, TYPED_AGAIN_AT)] }) : made));
  await open(page, "lang=en");
  await page.getByTestId("workflow-step-continue").click();
  const dialog = page.getByTestId("workflow-step-continue-confirm");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("workflow-run-typed-session")).toHaveCount(0);
  await page.getByTestId("workflow-step-continue-confirm-confirm").click();
  await expect(dialog.getByRole("alert")).toHaveText(english.workflows.runView.typedSinceEnd.again);
  await expect(dialog.locator("time")).toHaveAttribute("datetime", TYPED_AGAIN_AT);
  expect(await hidden(dialog.getByTestId("workflow-run-typed-since"))).toBe(0);
  await shot(page, "continue-again-desktop-en");
  await page.getByTestId("workflow-step-continue-confirm-confirm").click();
  await expect(dialog).toHaveCount(0);
  expect(posted.map((one) => one.body)).toEqual([{ nodeId: "second", confirm: true }, { nodeId: "second", confirm: true, typed: [{ nodeId: "pick", seen: TYPED_AGAIN_AT }] }]);
});

test("[TC-PDAUTO-241] on the smallest phone what the person typed comes before the rest, and the button is in the window", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await serve(page, { run: failedRun({ typedSinceEnd: [typedSince({ source: "keys" })] }) }, () => made);
  await open(page, "lang=ko");
  await page.getByTestId("workflow-step-continue").click();
  const dialog = page.getByTestId("workflow-step-continue-confirm");
  await expect(dialog.getByTestId("workflow-run-typed-session")).toHaveCount(1);
  expect(await hidden(dialog.getByTestId("workflow-run-typed-session"))).toBe(0);
  const button = (await page.getByTestId("workflow-step-continue-confirm-confirm").boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(568);
  await shot(page, "continue-small-ko");
});
