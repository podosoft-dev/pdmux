import { expect, test } from "@playwright/test";
import { ready } from "../helpers/hydration";
import { NOT_PORTED, usesSharedDesign } from "../helpers/admin-design";

// On a phone a table shows its most useful columns and never scrolls sideways:
// a column with `hideBelow` is hidden in the header and in every row, and a
// page that hides columns repeats their values in the row (row details).
test.describe("tables on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // A long address is what pushes a row wider than a phone: sign one up, which
  // also gives it a session and audit entries. The suite teardown removes it.
  test.beforeAll(async ({ playwright }) => {
    const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
    const api = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
    try {
      const email = `phone-table-${Date.now()}-with-a-rather-long-address@example.com`;
      const signUp = await api.post("/api/auth/sign-up/email", {
        data: { email, password: "Podokit3e-Str0ng!pw", name: "Phone table with a long display name" },
      });
      expect(signUp.ok()).toBeTruthy();
    } finally {
      await api.dispose();
    }
  });

  for (const path of ["/admin/users", "/admin/sessions", "/admin/audit"]) {
    test(`${path} fits the screen`, async ({ page }) => {
      await ready(page, path);
      test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
      const frame = page.locator('main [data-slot="table-container"]').first();
      await expect(frame.locator("tbody tr").first()).toBeVisible();
      await expect(frame.locator("tbody td").first()).not.toHaveText("…");
      const size = await frame.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(size.scroll, `${path}: the table is ${size.scroll}px wide in a ${size.client}px frame`)
        .toBeLessThanOrEqual(size.client);
      // Every header and the cells of the first row agree on the visible columns.
      const visible = await frame.evaluate((el) => {
        const shown = (cells: Element[]) => cells.filter((c) => (c as HTMLElement).offsetWidth > 0).length;
        return {
          head: shown([...el.querySelectorAll("thead th")]),
          row: shown([...el.querySelectorAll("tbody tr:first-child > td")]),
        };
      });
      expect(visible.row).toBe(visible.head);
      expect(visible.head).toBeGreaterThanOrEqual(2);
      if (path !== "/admin/users") {
        await expect(frame.locator('tbody tr:first-child [data-testid="row-details"]')).toBeVisible();
        // A repeated value is one line: a date, an address or a number never breaks inside
        // itself ("12/19/202" / "6,"). Only free text may wrap.
        const broken = await frame.evaluate((el) =>
          [...el.querySelectorAll('[data-testid="row-details"] dd:not([data-free-text])')]
            .filter((dd) => (dd as HTMLElement).offsetWidth > 0)
            .flatMap((dd) => {
              const line = parseFloat(getComputedStyle(dd).lineHeight);
              const height = dd.getBoundingClientRect().height;
              return height > line * 1.5 ? [`"${dd.textContent?.trim()}" is ${Math.round(height)}px tall, one line is ${line}px`] : [];
            }),
        );
        expect(broken, `${path}: a repeated value wraps`).toEqual([]);
      }
    });
  }
});

test("row details stay hidden where the columns show", async ({ page }) => {
  await ready(page, "/admin/sessions");
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  await expect(page.locator('main tbody tr').first()).toBeVisible();
  await expect(page.locator('main [data-testid="row-details"]').first()).toBeHidden();
});
