import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };

/** The phone's terminal header: what its line gives the session, its tags and the notes link. */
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

for (const [lang, copy] of [["en", en.notes], ["ko", ko.notes]] as const) {
  test(`[TC-PDUI-278] the notes link gives its word up to tags, a run or a notice and keeps its icon and name (${lang})`, async ({ page }) => {
    const link = page.getByTestId("phone-terminal-head").getByRole("link", { name: copy.all, exact: true });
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
