import { expect, test, type Locator, type Page } from "@playwright/test";
import { ready } from "../helpers/hydration";
import { expectOptionWhole, expectTriggerText, splitWords } from "../helpers/select-names";

// admin storageState (project default). A select that shows a name somebody
// typed keeps it inside its own box: the text ends left of the chevron, the
// trigger carries the whole name in `title`, and the open list shows all of it.
const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const headers = { origin: base };
const stamp = Date.now();
const NAMES = {
  // Up to 80 characters, the longest name a notification target may have.
  latin: `a-long-target-or-organization-name-without-any-spaces-for-a-select-${stamp}`,
  // Hangul written as escapes: a long Korean name with spaces, for measuring.
  korean: `\uc5f0\uad6c\uc2e4 \uc11c\ubc84\uc2e4 \ub450 \ubc88\uc9f8 \uc904\uc5d0 \uc788\ub294 \uc544\uc8fc \uae34 \uc774\ub984\uc758 \uac1c\ubc1c\uc6a9 \ud638\uc2a4\ud2b8 \ubaa9\ub85d ${stamp}`,
  // Long, but made of words that each fit a line: it must wrap at the spaces.
  words: `Research and development shared infrastructure staging environment webhook ${stamp}`,
  short: `Ops ${stamp}`,
} as const;
type Kind = keyof typeof NAMES;
// Whether the name is wider than the closed select at both sizes; null when it depends on the size.
const LONG: Record<Kind, boolean | null> = { latin: true, korean: null, words: true, short: false };
// 390 is a common phone; 1280 a desktop.
const WIDTHS = [390, 1280] as const;

/** Where the visible text of a trigger ends, against its chevron and the screen. */
async function measure(trigger: Locator): Promise<{ gap: number; right: number; clipped: boolean }> {
  return trigger.evaluate((element) => {
    const chevron = Array.from(element.querySelectorAll("svg")).at(-1)!;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let textRight = -Infinity;
    let clipped = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const laidOut = range.getBoundingClientRect().right;
      let edge = laidOut;
      // A clipping box between the text and the trigger hides what runs past it.
      for (let box = node.parentElement; box && box !== element.parentElement; box = box.parentElement) {
        if (getComputedStyle(box).overflowX !== "visible") edge = Math.min(edge, box.getBoundingClientRect().right);
      }
      clipped ||= edge < laidOut;
      textRight = Math.max(textRight, edge);
    }
    return { gap: chevron.getBoundingClientRect().left - textRight, right: element.getBoundingClientRect().right, clipped };
  });
}

async function expectInside(page: Page, trigger: Locator, name: string, kind: Kind, width: number): Promise<void> {
  await page.screenshot({ path: test.info().outputPath(`select-${kind}-${width}.png`) });
  const measured = await measure(trigger);
  expect(measured.gap, `the text ends ${-measured.gap}px past the chevron`).toBeGreaterThanOrEqual(0);
  expect(measured.right, "the select stays on the screen").toBeLessThanOrEqual(width);
  expect(await trigger.getAttribute("title")).toBe(name);
  if (kind === "short") expect(measured.clipped, "a short name is shown whole").toBe(false);
  const long = LONG[kind];
  if (long !== null) await expectTriggerText(trigger, long);
  await trigger.click();
  const option = page.getByRole("option", { name });
  await expect(option).toBeVisible();
  await expectOptionWhole(option, width);
  // Hangul may break between syllables by the browser's own rules; the check is for Latin words.
  if (kind !== "korean") expect(await splitWords(option), "a word that fits is not broken").toEqual([]);
  await page.screenshot({ path: test.info().outputPath(`select-${kind}-${width}-open.png`) });
  await page.keyboard.press("Escape");
}

for (const width of WIDTHS) {
  for (const kind of Object.keys(NAMES) as Kind[]) {
    test(`the parent organization select keeps a ${kind} name inside at ${width}px`, async ({ page }) => {
      const caps = await (await page.request.get("/api/account/capabilities")).json();
      test.skip(!caps?.organization, "organizations not enabled");
      const name = NAMES[kind];
      const created = await page.request.post("/api/auth/organization/create", {
        data: { name, slug: `select-${kind}-${width}-${stamp}` },
        headers,
      });
      expect(created.ok(), await created.text()).toBeTruthy();
      const organizationId = ((await created.json()) as { id: string }).id;
      try {
        await page.setViewportSize({ width, height: 800 });
        await ready(page, "/admin/organizations");
        await page.getByRole("button", { name: "New organization" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.locator("#o-parent").click();
        await page.getByRole("option", { name }).click();
        await expectInside(page, dialog.locator("#o-parent"), name, kind, width);
      } finally {
        await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
      }
    });

    test(`the target select of a notification rule keeps a ${kind} name inside at ${width}px`, async ({ page }) => {
      test.skip((await page.request.get("/api/admin/notifier/targets")).status() === 404, "notifier not installed");
      const name = NAMES[kind].replace(String(stamp), `${width}`);
      try {
        await page.setViewportSize({ width, height: 800 });
        await ready(page, "/admin/settings");
        await page.getByRole("tab", { name: "Notifications" }).click();
        const panel = page.getByTestId("notifier-settings");
        await panel.getByRole("tab", { name: "Targets" }).click();
        await page.getByTestId("notify-targets").getByRole("button", { name: "Add target" }).click();
        const form = page.getByTestId("notify-target-form");
        await form.getByLabel("Name").fill(name);
        await form.getByLabel("Channel").click();
        await page.getByRole("option", { name: "Webhook" }).click();
        await form.getByLabel("URL", { exact: true }).fill("https://hooks.example.com/podokit");
        await form.getByRole("button", { name: "Save" }).click();
        await expect(page.getByText("Target saved")).toBeVisible();

        await panel.getByRole("tab", { name: "Rules" }).click();
        await page.getByTestId("notify-rules").getByRole("button", { name: "Add rule" }).click();
        const ruleForm = page.getByTestId("notify-rule-form");
        await ruleForm.getByLabel("Target").click();
        await page.getByRole("option", { name }).click();
        await expectInside(page, ruleForm.locator("#notify-rule-target"), name, kind, width);
      } finally {
        const listed = await page.request.get("/api/admin/notifier/targets");
        const all = listed.ok() ? ((await listed.json()) as { targets: Array<{ id: string; name: string }> }).targets : [];
        for (const target of all.filter((t) => t.name === name)) await page.request.delete(`/api/admin/notifier/targets/${target.id}`);
      }
    });
  }
}
