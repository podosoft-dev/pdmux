import { expect, test } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { failed, openRun, step } from "./run-rows.fixture";

for (const [width, height] of [[390, 844], [1440, 900]] as const) {
  for (const [lang, words] of [["en", en], ["ko", ko]] as const) {
    test(`[TC-PDAUTO-690] unconfirmed answers and reasons fit an open step (${lang}, ${width})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const { codes, task } = words.workflows.runView;
      const query = `lang=${lang}${(width === 390) === (lang === "en") ? "&dark" : ""}`;
      const steps = [
        step("changed", "write", 1, 2, { nodeType: "agent.answer", status: "failed", code: "ASK_CHANGED", output: null }),
        step("unconfirmed", "changes", 4, 2, { nodeType: "agent.answer", status: "failed", code: "KEYS_NO_EFFECT", output: null }),
        step("moved", "last", 7, 2, { nodeType: "agent.wait", output: { held: "moved" } }),
        step("held", "tell", 10, 2, { nodeType: "agent.wait", output: { held: "not-pressed" } }),
      ];
      await openRun(page, query, { ...failed(), steps });
      for (const [id, part, text] of [
        ["changed", "message", codes.ASK_CHANGED], ["unconfirmed", "message", codes.KEYS_NO_EFFECT],
        ["moved", "held", task.held.moved], ["held", "held", task.held["not-pressed"]],
      ] as const) {
        const row = page.locator(`[data-step-id="${id}"]`).getByTestId("workflow-timeline-entry");
        if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
        const line = page.getByTestId("workflow-timeline-open").getByTestId(`workflow-step-${part}`);
        await expect(line).toContainText(text);
        const box = await line.evaluate((item) => {
          const { width, height } = item.getBoundingClientRect();
          return { width, height, x: item.scrollWidth - item.clientWidth, y: item.scrollHeight - item.clientHeight };
        });
        expect(box.width).toBeGreaterThan(0);
        expect(box.height).toBeGreaterThan(0);
        expect([box.x, box.y]).toEqual([0, 0]);
        expect(await clipped(page, "[data-testid=workflow-timeline-open]")).toEqual([]);
        if (process.env.SHOTS) console.log(lang, width, id, box);
        await shot(page, `answer-${lang}-${width}-${id}`);
      }
    });
  }
}
