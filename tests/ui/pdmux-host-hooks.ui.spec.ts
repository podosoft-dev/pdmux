import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { boxFacts, expectViewportBound } from "../helpers/geometry";

/**
 * Whether a host's coding CLIs have the hooks workflows rely on, as the screen says it
 * (issue #65). The fleet is mocked: the real agents of this stack report whatever their own
 * home holds, and the states below need `partial`, `absent` and a CLI that is not there.
 *
 * ⚠ WRITTEN AGAINST THE MARKUP, NOT YET RUN. The first run is the proof; until then the only
 * things measured were static stand-ins of these components.
 */

import { mockHost } from "../helpers/fleet";
import { NAME, BEHIND, behind, installed, unknown, never, away, fleet } from "../helpers/host-hooks";

test.describe("[TC-PDWEB-169] the host screen's Hooks block", () => {
  test("[TC-PDWEB-169] says each program's state, events and version, and gives the command with a copy control", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind]);
    await ready(page, `/hosts/${String(behind.id)}`);

    const card = page.getByTestId("host-hooks");
    await expect(card).toBeVisible();
    const rows = card.getByTestId("host-hook");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Incomplete");
    await expect(rows.nth(0)).toContainText("8 of 10 events");
    await expect(rows.nth(0)).toContainText("2.1.346");
    await expect(rows.nth(1)).toContainText("Not installed");
    await expect(rows.nth(2)).toContainText("Installed");
    // One command per program that has one: the edited Claude files, and Codex with its provider.
    await expect(card.getByTestId("host-hooks-command").first()).toHaveText("/opt/pdmux/bin/pdmux-agent hooks install");
    // What hooks are is behind the circled i of the card's title.
    await card.getByRole("button", { name: "Help: Hooks", exact: true }).click();
    await expect(page.getByTestId("info-hint-content")).toContainText("Hooks are small scripts a coding CLI runs");
    await page.keyboard.press("Escape");

    // The copy control is a mouse-sized button here and carries the command to the clipboard.
    await card.getByTestId("host-hooks-copy").first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("/opt/pdmux/bin/pdmux-agent hooks install");

    // Nothing is cut or pushed off the card, and the long host name does not break the page.
    await expectViewportBound(page);
    const box = await boxFacts(card);
    expect(box.width).toBeGreaterThan(300);
  });

  test("[TC-PDWEB-169] says nothing is missing for an installed host and keeps the command away", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [installed]);
    await ready(page, `/hosts/${String(installed.id)}`);
    await expect(page.getByTestId("host-hooks").getByTestId("host-hook")).toHaveCount(1);
    await expect(page.getByTestId("host-hooks-fix")).toHaveCount(0);
  });

  test("[TC-PDWEB-169] says an agent that never reported has not reported, not that hooks are missing", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [unknown]);
    await ready(page, `/hosts/${String(unknown.id)}`);
    await expect(page.getByTestId("host-hooks-checked")).toContainText("has not reported");
    await expect(page.getByTestId("host-hook")).toHaveCount(0);
    await expect(page.getByTestId("host-hooks-fix")).toHaveCount(0);
  });
});

test.describe("[TC-PDWEB-171] the hosts table chip", () => {
  test("[TC-PDWEB-171] shows one chip for a connected host that is behind, and nothing for the others", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind, installed, unknown, never, away]);
    await ready(page, "/hosts");
    await expect(page.getByRole("row").filter({ hasText: "hooks-ok" })).toBeVisible();

    const chips = page.locator("[data-pdmux-hook-chip]:visible");
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toContainText("Hooks: Not installed");
    // Installed, unknown, never connected and away: no chip, and no word either.
    for (const label of ["hooks-ok", "hooks-unknown", "hooks-never", "hooks-away"]) {
      await expect(page.getByRole("row").filter({ hasText: label }).locator("[data-pdmux-hook-chip]")).toHaveCount(0);
    }
  });

  test("[TC-PDWEB-171] draws the chip once per row at both widths, and a table of nothing but chips stays inside the screen", async ({ page }) => {
    const rows = Array.from({ length: 8 }, (_, index) => mockHost(`hooks-row-${index}-${NAME}`, { id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, hookState: BEHIND, aiPrograms: null }));
    await fleet(page, rows);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await ready(page, "/hosts");
      await expect(page.locator("[data-pdmux-hook-chip]:visible")).toHaveCount(rows.length);
      await expectViewportBound(page);
    }
  });
});

test("[TC-PDWEB-261] on a phone the hosts table row keeps the host name its room, and the chip is whole on the second line", async ({ page }) => {
  const other = mockHost(`hooks-short`, { id: "00000000-0000-4000-8000-0000000000aa", hookState: BEHIND, aiPrograms: null });
  await fleet(page, [behind, other]);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await ready(page, "/hosts");
    const row = page.locator(`[data-pdmux-host-row="${String(behind.id)}"]`);
    await expect(row.locator("[data-pdmux-hook-chip]")).toBeVisible();
    const facts = await row.evaluate((cell) => {
      const name = cell.querySelector<HTMLElement>("a.truncate")!;
      const chip = cell.querySelector<HTMLElement>("[data-pdmux-hook-chip]")!;
      const word = chip.querySelector<HTMLElement>("span.whitespace-nowrap")!;
      const cellBox = cell.getBoundingClientRect();
      const nameBox = name.getBoundingClientRect();
      const chipBox = chip.getBoundingClientRect();
      return {
        nameWidth: nameBox.width,
        nameBottom: nameBox.bottom,
        chipTop: chipBox.top,
        chipInside: chipBox.left >= cellBox.left - 0.5 && chipBox.right <= cellBox.right + 0.5,
        chipWhole: word.scrollWidth <= word.clientWidth + 0.5 && chipBox.width > 0,
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(facts.nameWidth, `${width}: the host name keeps 64px`).toBeGreaterThanOrEqual(64);
    expect(facts.chipTop, `${width}: the chip is below the name`).toBeGreaterThanOrEqual(facts.nameBottom - 1);
    expect(facts.chipInside, `${width}: the chip is inside the row`).toBe(true);
    expect(facts.chipWhole, `${width}: the chip's word is whole`).toBe(true);
    expect(facts.pageOverflow, `${width}: the page does not scroll sideways`).toBeLessThanOrEqual(0);
  }
});

test.describe("[TC-PDWEB-172] the home host card chip", () => {
  test("[TC-PDWEB-172] shows the same chip for a connected host that is behind, and none otherwise", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind, installed, unknown, never, away]);
    await ready(page, "/");
    await expect(page.getByTestId("home-hosts-list")).toBeVisible();
    await expect(page.getByTestId("home-host-hooks")).toHaveCount(1);
    await expect(page.getByTestId("home-host-hooks")).toContainText("Hooks: Not installed");
  });

  test("[TC-PDWEB-172] on a phone the chip is on the row's second line, whole, on top, and leads to the hooks card", async ({ page }) => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await fleet(page, [behind, installed]);
      await ready(page, "/");
      const rows = page.locator("[data-pdmux-home-host]");
      const chip = page.getByTestId("home-host-hooks");
      await expect(chip).toHaveCount(1);
      // The name is the link's first line: on a PC (and in the layout before) the link also holds the sentence.
      const name = rows.filter({ has: chip }).getByTestId("home-host-link").locator("span.truncate").first();
      const plain = rows.filter({ hasNot: chip }).getByTestId("home-host-link").locator("span.truncate").first();
      const [nameBox, chipBox, plainBox] = [await name.boundingBox(), await chip.boundingBox(), await plain.boundingBox()];
      await page.screenshot({ path: test.info().outputPath(`home-chip-${width}.png`) });
      // A link inside the row's link is not allowed. Beside the row's link the chip left the name 52px of 320 (2026-12-17),
      // so it is on the second line, below the name, and the name is as wide as in a row without a chip.
      expect(chipBox!.width).toBeGreaterThan(0);
      expect(chipBox!.x + chipBox!.width, `${width}: the chip is inside the screen`).toBeLessThanOrEqual(width + 0.5);
      expect(chipBox!.y, `${width}: the chip is below the name`).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
      expect(nameBox!.width, `${width}: the name keeps its room`).toBeGreaterThanOrEqual(plainBox!.width - 1);
      // The row's link is stretched over the row: a press on the chip must land on the chip, not on the row.
      const onTop = await chip.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return hit !== null && element.contains(hit);
      });
      expect(onTop, `${width}: a press on the chip lands on the row's link`).toBe(true);
      await expect(chip).toHaveAttribute("href", /#host-hooks$/);
      await expectViewportBound(page);
    }
  });
});
