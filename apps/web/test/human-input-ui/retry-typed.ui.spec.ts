import { expect, test } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { failedRun, HOST, open, refused, serve, SESSION, typedSince, TYPED_AGAIN_AT, TYPED_AT } from "./run";

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const CATALOGS = { en: english, ko: korean } as const;
const RETRY = "/api/workflows/runs/run-1/steps/step-second/retry";

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-471] the retry dialog names the session and when a person typed, and only its button starts it, ${size.name} ${lang}`, async ({ page }) => {
      const words = CATALOGS[lang].workflows.runView;
      await page.setViewportSize(size);
      // The page was open before the person typed: the dialog must not go by what it read then.
      const state = { run: failedRun() };
      const posted = await serve(page, state, () => ({ status: 200, json: { run: failedRun(), outcome: "retried" } }));
      await open(page, `lang=${lang}`);
      await page.getByTestId("workflow-step-retry").waitFor();
      state.run = failedRun({ typedSinceEnd: [typedSince({ source: "keys" })] });
      await page.getByTestId("workflow-step-retry").click();
      const dialog = page.getByTestId("workflow-step-retry-confirm");
      await expect(dialog.getByTestId("workflow-run-typed-session")).toHaveCount(1);
      await expect(dialog).toContainText(words.typedSinceEnd.title.replace("{session}", SESSION).replace("{host}", HOST));
      await expect(dialog).toContainText(CATALOGS[lang].humanInput.keys);
      await expect(dialog.locator("time")).toHaveAttribute("datetime", TYPED_AT);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      expect(posted).toEqual([]);
      expect(await clipped(page)).toEqual([]);
      // Nothing of the question is scrolled out of sight, and its button is on the screen.
      const details = page.getByTestId("workflow-step-retry-confirm-details");
      expect(await details.evaluate((element) => [element.scrollHeight - element.clientHeight, element.scrollWidth - element.clientWidth])).toEqual([0, 0]);
      const button = (await page.getByTestId("workflow-step-retry-confirm-confirm").boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual(size.height);
      await shot(page, `retry-${size.name}-${lang}`);
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await shot(page, `retry-${size.name}-${lang}-dark`);
      await page.getByTestId("workflow-step-retry-confirm-confirm").click();
      await expect(dialog).toHaveCount(0);
      expect(posted).toEqual([{ path: RETRY, body: { revision: 4, typed: [{ nodeId: "pick", seen: TYPED_AT }] } }]);
    });
  }
}

test("[TC-PDWEB-471] typed again while the dialog was open, it stays, says so and asks about the newer typing", async ({ page }) => {
  const state = { run: failedRun({ typedSinceEnd: [typedSince({ source: "keys" })] }) };
  const posted = await serve(page, state, (_path, body) => {
    const [read] = (body.typed ?? []) as Array<{ seen: string }>;
    if (read?.seen === TYPED_AGAIN_AT) return { status: 200, json: { run: failedRun(), outcome: "retried" } };
    state.run = failedRun({ typedSinceEnd: [typedSince({ source: "prompt" }, TYPED_AGAIN_AT)] });
    return refused("LEASE_INTERVENED", { nodeId: "pick" });
  });
  await open(page, "lang=en");
  await page.getByTestId("workflow-step-retry").click();
  await page.getByTestId("workflow-step-retry-confirm-confirm").click();
  const dialog = page.getByTestId("workflow-step-retry-confirm");
  await expect(dialog.getByRole("alert")).toHaveText(english.workflows.runView.typedSinceEnd.again);
  await expect(dialog.locator("time")).toHaveAttribute("datetime", TYPED_AGAIN_AT);
  await shot(page, "retry-again-desktop-en");
  // A read in the background does not change what the person is answering for.
  state.run = failedRun({ typedSinceEnd: [typedSince({ source: "keys" }, "2026-12-16T00:09:09.000Z")] });
  await page.evaluate(() => (window as unknown as { runsChanged: () => void }).runsChanged());
  await page.waitForResponse((response) => response.url().endsWith("/workflows/runs/run-1"));
  await expect(dialog.locator("time")).toHaveAttribute("datetime", TYPED_AGAIN_AT);
  await page.getByTestId("workflow-step-retry-confirm-confirm").click();
  await expect(dialog).toHaveCount(0);
  expect(posted.map((one) => one.body)).toEqual([TYPED_AT, TYPED_AGAIN_AT].map((seen) => ({ revision: 4, typed: [{ nodeId: "pick", seen }] })));
});

test("[TC-PDWEB-471] skipping asks the same, and a run nobody typed into asks as before", async ({ page }) => {
  const state = { run: failedRun({ typedSinceEnd: [typedSince(null)] }) };
  const posted = await serve(page, state, () => ({ status: 200, json: { run: failedRun(), outcome: "retried" } }));
  await open(page, "lang=en");
  await page.getByTestId("workflow-step-skip").click();
  await expect(page.getByTestId("workflow-step-skip-confirm").getByTestId("workflow-run-typed-session")).toHaveCount(1);
  await page.getByTestId("workflow-step-skip-confirm-confirm").click();
  await expect(page.getByTestId("workflow-step-skip-confirm")).toHaveCount(0);
  state.run = failedRun();
  await page.getByTestId("workflow-step-retry").click();
  await expect(page.getByTestId("workflow-step-retry-confirm")).toBeVisible();
  await expect(page.getByTestId("workflow-run-typed-session")).toHaveCount(0);
  await page.getByTestId("workflow-step-retry-confirm-confirm").click();
  await expect(page.getByTestId("workflow-step-retry-confirm")).toHaveCount(0);
  expect(posted.map((one) => one.body)).toEqual([{ revision: 4, typed: [{ nodeId: "pick", seen: TYPED_AT }] }, { revision: 4 }]);
});
