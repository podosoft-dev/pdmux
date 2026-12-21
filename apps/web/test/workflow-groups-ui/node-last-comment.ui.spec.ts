import { parseWorkflow } from "@pdmux/core";
import { expect, test } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openNode, word } from "./node-panel.fixture";

/** `issue.find`: whose the last comment is and how old, chosen in the settings, saved, and there when the step is opened again. */

const BASE = { connection: "github", project: "acme/app" };
const CHOSEN = { ...BASE, lastCommentBy: "others", quietMinutes: 10 };

for (const [width, height, lang] of [[390, 844, "ko"], [1440, 900, "en"]] as const) {
  test(`[TC-PDWEB-560] chosen, saved and opened again at ${width}px (${lang})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
    const page = await context.newPage();
    const look = `lang=${lang}`;
    const panel = await openNode(page, "issue.find", { look, config: BASE });
    const by = panel.getByLabel(word(lang, "fields/lastCommentBy"), { exact: true });
    const quiet = panel.getByLabel(word(lang, "fields/quietMinutes"), { exact: true });
    await by.click();
    await expect(page.getByRole("option")).toHaveText([word(lang, "sheet/unset"), word(lang, "values/lastCommentBy/others"), word(lang, "values/lastCommentBy/connection")]);
    await page.getByRole("option", { name: word(lang, "values/lastCommentBy/others"), exact: true }).click();
    await quiet.fill("10");
    const draft = async (): Promise<Record<string, unknown>> => JSON.parse((await page.getByTestId("draft").textContent())!) as Record<string, unknown>;
    expect(await draft()).toEqual(CHOSEN);

    // Saved as the server saves it: what it gives back is what the panel opens with.
    const saved = parseWorkflow(await page.evaluate(() => JSON.parse(JSON.stringify((window as unknown as { workflowEditor: { draft: unknown } }).workflowEditor.draft))));
    expect(saved.ok ? [] : saved.issues).toEqual([]);
    const config = saved.ok ? saved.definition.nodes.find((node) => node.id === "node")!.config : {};
    await openNode(page, "issue.find", { look, config: BASE });
    await expect(quiet).toHaveValue("");
    await openNode(page, "issue.find", { look, config });
    await expect(by).toHaveText(word(lang, "values/lastCommentBy/others"));
    await expect(quiet).toHaveValue("10");

    // Both can be seen whole, each with its line of limits under it.
    for (const [field, name] of [[by, "lastCommentBy"], [quiet, "quietMinutes"]] as const) {
      await field.scrollIntoViewIfNeeded();
      const rule = panel.getByText(word(lang, `fieldRules/${name}`), { exact: true });
      const [box, under] = [(await field.boundingBox())!, (await rule.boundingBox())!];
      expect(box.height).toBeGreaterThanOrEqual(width < 600 ? 44 : 32);
      expect(under.y).toBeGreaterThanOrEqual(box.y + box.height);
      expect(Math.abs(under.x - box.x)).toBeLessThanOrEqual(1);
      expect(Math.max(box.x + box.width, under.x + under.width)).toBeLessThanOrEqual(width);
    }
    expect(await clipped(page)).toEqual([]);
    await shot(page, `last-comment-${width}-${lang}`);

    // Taken out again, nothing of them is left.
    await by.click();
    await page.getByRole("option", { name: word(lang, "sheet/unset"), exact: true }).click();
    await quiet.fill("");
    expect(await draft()).toEqual(BASE);
    await context.close();
  });
}

test("[TC-PDWEB-560] asking what is new hides both, and they come back without it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await openNode(page, "issue.find", { config: { ...CHOSEN, peek: true } });
  const by = panel.getByLabel(word("en", "fields/lastCommentBy"), { exact: true });
  const recent = panel.getByLabel(word("en", "fields/recentMinutes"), { exact: true });
  await expect(by).toBeVisible();
  await recent.fill("30");
  await expect(by).toHaveCount(0);
  await expect(page.getByTestId("draft")).toHaveText(JSON.stringify({ ...BASE, peek: true, recentMinutes: 30 }));
  await recent.fill("");
  await expect(by).toBeVisible();
});
