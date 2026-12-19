import { expect, test } from "@playwright/test";
import { ready } from "../helpers/hydration";
import { NOT_PORTED, usesSharedDesign } from "../helpers/admin-design";

// On a phone a table shows its most useful columns and never scrolls sideways:
// a column with `hideBelow` is hidden in the header and in every row, and a
// page that hides columns repeats their values in the row (row details).
test.describe("tables on a phone", () => {
  test.use({ hasTouch: true, isMobile: true });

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

  // 390 is a common phone, 320 the smallest one still in use.
  for (const [width, path] of [390, 320].flatMap((w) =>
    ["/admin/users", "/admin/sessions", "/admin/audit"].map((p) => [w, p] as const),
  )) {
    test(`${path} fits a ${width}px screen`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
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
      if (path === "/admin/audit") {
        // The time column is a value too: the row lets cells wrap, the time must not.
        const times = await frame.evaluate((el) =>
          [...el.querySelectorAll("tbody td:first-child > span")]
            .filter((span) => (span as HTMLElement).offsetWidth > 0)
            .flatMap((span) => {
              const line = parseFloat(getComputedStyle(span).lineHeight);
              const height = span.getBoundingClientRect().height;
              return height > line * 1.5 ? [`"${span.textContent?.trim()}" is ${Math.round(height)}px tall`] : [];
            }),
        );
        expect(times, `${path} at ${width}px: a time wraps`).toEqual([]);
      }
      if (path !== "/admin/users") {
        await expect(frame.locator('tbody [data-testid="row-details"]').first()).toBeVisible();
        // A repeated value (a date, an address, a number) is whole and on one line: it
        // never breaks inside itself ("12/19/202" / "6,") and is never cut ("Expires
        // 12/1…"). The details span the row, so a date and time fits even at 320. Only
        // free text may wrap or end with an ellipsis.
        const broken = await frame.evaluate((el) =>
          [...el.querySelectorAll('[data-testid="row-details"] dd:not([data-free-text])')]
            .filter((dd) => (dd as HTMLElement).offsetWidth > 0)
            .flatMap((node) => {
              const dd = node as HTMLElement;
              const text = `"${dd.textContent?.trim()}"`;
              const line = parseFloat(getComputedStyle(dd).lineHeight);
              const height = dd.getBoundingClientRect().height;
              if (height > line * 1.5) return [`${text} is ${Math.round(height)}px tall, one line is ${line}px`];
              if (dd.scrollWidth > dd.clientWidth) return [`${text} is cut: ${dd.scrollWidth}px of text in ${dd.clientWidth}px`];
              return [];
            }),
        );
        expect(broken, `${path} at ${width}px: a repeated value is broken or cut`).toEqual([]);
      }
    });
  }
});

test.describe("a pager with many pages on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 844 } });

  test("fits the table on the first, a middle, and the last page", async ({ page }) => {
    // 180 people are 12 pages. Only the total is changed, so the test does not
    // depend on how many accounts the database holds.
    await page.route(/\/api\/admin\/users\?/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items: unknown[]; total: number };
      await route.fulfill({ response, json: { ...body, total: 180 } });
    });
    await ready(page, "/admin/users");
    const frame = page.locator('main [data-slot="table-container"]').first();
    const pager = frame.getByRole("navigation", { name: "Pagination" });
    const last = pager.getByRole("button", { name: "Page 12", exact: true });
    await expect(last).toBeVisible();
    const fits = async (where: string): Promise<void> => {
      const size = await frame.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(size.scroll, `${where}: the table is ${size.scroll}px wide in a ${size.client}px frame`)
        .toBeLessThanOrEqual(size.client);
      await expect(pager.locator('[aria-current="page"]')).toBeVisible();
    };
    const next = pager.getByRole("button", { name: "Go to next page" });
    await fits("page 1");
    for (let current = 2; current <= 6; current += 1) {
      await next.click();
      await expect(pager.getByRole("button", { name: `Page ${current}`, exact: true })).toBeVisible();
      await fits(`page ${current}`);
    }
    await last.click();
    await fits("page 12");
  });
});

test("row details stay hidden where the columns show", async ({ page }) => {
  await ready(page, "/admin/sessions");
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  await expect(page.locator('main tbody tr').first()).toBeVisible();
  await expect(page.locator('main [data-testid="row-details"]').first()).toBeHidden();
});
