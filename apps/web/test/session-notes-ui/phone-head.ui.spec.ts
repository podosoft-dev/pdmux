import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };

/** The phone's terminal header: what its line gives the session, its tags and the chat link. */
test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

const RUN = { runId: "00000000-0000-4000-8000-000000000001", label: "Fix an issue", tags: ["ACME-101"] };
const head = (query: Record<string, string>): string => `/?${new URLSearchParams({ part: "head", actions: "", ...query })}`;

/** The tag box and the chips drawn in it, in px from the box's left edge. */
function tagLine(page: Page): Promise<{ box: number; row: number; chips: { text: string; right: number }[] }> {
  return page.getByTestId("phone-session-tags").evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      box: box.width,
      row: element.firstElementChild!.getBoundingClientRect().width,
      chips: [...element.querySelectorAll(".pdmux-pane-tag")].map((chip) => ({ text: chip.textContent ?? "", right: chip.getBoundingClientRect().right - box.left })),
    };
  });
}

for (const [lang, copy] of [["en", en.conversationNav], ["ko", ko.conversationNav]] as const) {
  test(`[TC-PDUI-278] the chat link gives its word up to tags, a run or a notice and keeps its icon and name (${lang})`, async ({ page }) => {
    const link = page.getByTestId("phone-terminal-head").getByRole("link", { name: copy.title, exact: true });
    const word = link.getByText(copy.title, { exact: true });
    await page.goto(head({ lang }));
    await expect(word).toBeVisible();

    const detailed: Record<string, Record<string, string>> = {
      tags: { label: "Shop", tags: "on-call,canary" },
      run: { label: "Shop", host: JSON.stringify({ session: { automation: { lease: { run: RUN } } } }) },
      notice: { notice: "Reconnecting" },
    };
    for (const [what, query] of Object.entries(detailed)) {
      await page.goto(head({ lang, ...query }));
      await expect(link, what).toBeVisible();
      await expect(link.locator("svg"), what).toBeVisible();
      await expect(word, what).toBeHidden();
      const box = (await link.boundingBox())!;
      expect(Math.min(box.width, box.height), `${what}: the link is a full touch target`).toBeGreaterThanOrEqual(44);
      if (what === "run") await expect(page.locator("[data-pdmux-run-chip]")).toBeVisible();
      if (what === "notice") await expect(page.getByTestId("phone-notice")).toBeVisible();
      if (what === "tags") expect((await tagLine(page)).chips.map((chip) => chip.text), "both short tags are whole beside a short name").toEqual(["on-call", "canary"]);
    }
  });
}

test("[TC-PDUI-349] a font that arrives after the header was measured is measured again, so no chip is cut", async ({ page }) => {
  // Before the fix (Linux Chromium headless, dpr 1): a box of 84px kept for chips that had grown to 93px, for good.
  // The page is drawn, measured and settled in the fallback font; the web font comes only then.
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  await page.route("**/*.woff2", async (route) => {
    held += 1;
    await released;
    await route.continue();
  });
  await page.goto(head({ label: "Shop", tags: "on-call,canary" }), { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
  await expect.poll(() => held).toBeGreaterThan(0);
  // Let the page's own late changes (its words, the notes' counts) pass: each measures the line again, and one
  // that came after the font would hide a header that never does so for the font.
  await page.waitForTimeout(500);
  const before = await tagLine(page);
  expect(before.chips).toHaveLength(2);
  expect(Math.abs(before.box - before.row), "the box fits its chips in the fallback font").toBeLessThanOrEqual(0.5);

  release();
  await expect.poll(async () => (await tagLine(page)).row, { message: "the web font draws the chips in another width" }).not.toBe(before.row);
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect.poll(async () => { const now = await tagLine(page); return Math.abs(now.box - now.row); }, { message: "the box fits its chips in the web font" }).toBeLessThanOrEqual(0.5);
  const after = await tagLine(page);
  for (const chip of after.chips) expect(chip.right, `chip ${chip.text} is whole inside its box`).toBeLessThanOrEqual(after.box + 0.5);
});
