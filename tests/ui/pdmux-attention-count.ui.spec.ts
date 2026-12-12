import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { openSidebar } from "../helpers/shell";
import { HEIGHT, SURFACES, expectAttention, expectShape, mockAttention, paintOf, workflowsOn, type Paint } from "../helpers/attention";

/**
 * A count that asks the person to act is one badge (2026-12-10 review). The Workflows count
 * in the column was the primary colour — a black dot in light, a pale one in dark — and its
 * digit was drawn in the column's own text colour, so the dot was all anybody saw. The host
 * row's count was amber-600 under white, 3.2:1. Now every such count is the attention hue,
 * a circle for one digit, and the status word that points at the same thing shares the hue.
 */

/**
 * The rail's Home count, the host row's and the toolbar's inbox are on the terminal page; the
 * card is on home. Home counts the approvals plus the one waiting session (`WAITING`).
 */
async function open(page: Page, count: number, theme: "light" | "dark"): Promise<void> {
  await mockAttention(page, count, theme);
  await ready(page, "/terminals");
  await openSidebar(page);
  await expect(page.getByTestId("workflow-inbox")).toHaveAttribute("data-count", String(count));
}

async function paints(page: Page): Promise<Record<"nav" | "host" | "inbox" | "card", Paint>> {
  const nav = expectAttention("the Home count", await paintOf(page, SURFACES.nav), HEIGHT.nav);
  const host = expectAttention("the host row's count", await paintOf(page, SURFACES.host));
  const inbox = expectAttention("the inbox count", await paintOf(page, SURFACES.inbox));
  await openHome(page);
  return { nav, host, inbox, card: expectAttention("the card's count", await paintOf(page, SURFACES.card)) };
}

async function openHome(page: Page): Promise<void> {
  await page.getByTestId("shell-nav-dashboard").click();
  await expect(page.locator(SURFACES.card)).toBeVisible();
}

test.describe("[TC-PDWEB-068] a count that asks you to act is one attention badge", () => {
  for (const width of [1440, 1280]) {
    for (const theme of ["light", "dark"] as const) {
      test(`at ${width} in ${theme}: the column, the inbox and the card draw the same readable circle`, { tag: "@exclusive" }, async ({ page, request }) => {
        const restore = await workflowsOn(request);
        try {
          await page.setViewportSize({ width, height: 900 });
          await open(page, 1, theme);
          const drawn = await paints(page);
          for (const [name, paint] of Object.entries(drawn)) expectShape(name, paint);
          expect(new Set(Object.values(drawn).map((paint) => paint.bg)), "one hue for every count").toEqual(new Set([drawn.nav.bg]));
          // The status word for the same state wears the same hue.
          const pill = await paintOf(page, SURFACES.pill);
          expect(pill?.bg).toBe(drawn.nav.bg);
          expect(pill!.ratio).toBeGreaterThanOrEqual(4.5);

          // The words a screen reader gets: Home's count says itself (the approval and the waiting
          // session), the inbox's is the button's name, the card's is its label.
          await expect(page.getByTestId("shell-nav-count")).toContainText("2 waiting for you");
          await expect(page.locator(SURFACES.card)).toHaveAttribute("aria-label", /\d/);
          await page.getByTestId("shell-nav-terminals").click();
          await expect(page.getByTestId("workflow-inbox-count")).toHaveAttribute("aria-hidden", "true");
          await expect(page.getByTestId("workflow-inbox")).toHaveAccessibleName("1 approvals waiting");
        } finally {
          await restore();
        }
      });
    }
  }

  test("two digits make a pill, and past 99 the count says 99+", { tag: "@exclusive" }, async ({ page, request }) => {
    const restore = await workflowsOn(request);
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, 12, "light");
      const twelve = async (): Promise<void> => {
        for (const [name, selector] of [["nav", SURFACES.nav], ["inbox", SURFACES.inbox]] as const) {
          const paint = expectAttention(name, await paintOf(page, selector), HEIGHT[name]);
          expect(paint.figure.length, name).toBe(2);
          expectShape(name, paint);
        }
        await openHome(page);
        const card = expectAttention("card", await paintOf(page, SURFACES.card), HEIGHT.card);
        expect(card.figure.length, "card").toBe(2);
        expectShape("card", card);
      };
      await twelve();

      await page.unrouteAll({ behavior: "ignoreErrors" });
      await open(page, 120, "light");
      for (const selector of [SURFACES.nav, SURFACES.inbox]) {
        expect((await paintOf(page, selector))?.figure).toBe("99+");
      }
      await openHome(page);
      expect((await paintOf(page, SURFACES.card))?.figure).toBe("99+");
    } finally {
      await restore();
    }
  });
});
