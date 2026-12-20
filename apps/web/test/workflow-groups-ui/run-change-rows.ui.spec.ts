import { expect, test } from "@playwright/test";
import { contrast } from "../contrast";
import { shot } from "./looks";
import { after, openRun, running } from "./run-rows.fixture";

/** What a person did to a run, among its steps: read as easily as a step, whether or not it leads to one. */
const changes = [
  { at: after(130), byName: "Ada", action: "update", revision: 2, nodeId: "last", fields: ["config"] },
  { at: after(400), byName: "Ada", action: "pause", revision: 3 },
  { at: after(460), byName: "Grace", action: "resume", revision: 4 },
];

for (const theme of ["light", "dark"] as const) {
  for (const [width, height, lang] of [[1440, 900, "en"], [1440, 900, "ko"], [390, 844, "en"], [390, 844, "ko"], [320, 568, "en"], [320, 568, "ko"]] as const) {
    test(`[TC-PDAUTO-534] a pause and a resume are read without effort (${theme}, ${width}px, ${lang})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openRun(page, `lang=${lang}${theme === "dark" ? "&dark" : ""}`, { ...running(), changes });
      const rows = page.getByTestId("workflow-timeline-change");
      await expect(rows).toHaveCount(3);
      const measured: Record<string, number[]> = {};
      for (const action of ["pause", "resume", "update"]) {
        const row = page.locator(`[data-testid='workflow-timeline-change'][data-action='${action}']`);
        // The time, what was done, and the mark of a person's change.
        measured[action] = [await contrast(row.locator("span").first()), await contrast(row.getByTestId("workflow-timeline-change-text")), await contrast(row.locator("span[title] > span").first())];
      }
      console.log(`TC-PDAUTO-534 ${theme} ${width} ${JSON.stringify(measured, (_key, value: unknown) => (typeof value === "number" ? Number(value.toFixed(2)) : value))}`);
      await rows.nth(1).scrollIntoViewIfNeeded();
      await shot(page, `run-changes-${width}-${lang}-${theme}`);
      for (const [action, found] of Object.entries(measured)) for (const ratio of found) expect(ratio, action).toBeGreaterThanOrEqual(4.5);
    });
  }
}

test("[TC-PDAUTO-534] only a change that leads to a step is something to press", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRun(page, "lang=en", { ...running(), changes });
  const list = page.getByTestId("workflow-timeline-change");
  await expect(list).toHaveCount(3);
  await expect(page.getByRole("button", { name: /changed Final check/ })).toBeEnabled();
  for (const words of [/Ada paused the run/, /Grace resumed the run/]) {
    await expect(list.filter({ hasText: words })).toBeVisible();
    await expect(page.getByRole("button", { name: words })).toHaveCount(0);
  }
  // All three start at one line, pressed or not.
  const starts = await list.evaluateAll((rows) => rows.map((row) => Math.round(row.firstElementChild!.getBoundingClientRect().left)));
  expect(new Set(starts).size).toBe(1);
});
