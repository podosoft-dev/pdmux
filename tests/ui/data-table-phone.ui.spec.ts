import { expect, test, type Locator } from "@playwright/test";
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
      // While the rows load, the table shows one cell that spans every column.
      await expect(frame.locator("tbody tr").first().locator("td:not([colspan])").first()).toBeVisible();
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
    test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
    const frame = page.locator('main [data-slot="data-table"]').first();
    const pager = frame.getByRole("navigation", { name: "Pagination" });
    const last = pager.getByRole("button", { name: "Page 12", exact: true });
    await expect(last).toBeVisible();
    const fits = async (where: string): Promise<void> => {
      // The pager, not the columns: which ones a phone shows is the page's choice, and the page is the app's own.
      const [outer, inner] = [await frame.boundingBox(), await pager.boundingBox()];
      expect(inner!.x, `${where}: the page buttons start in the table's frame`).toBeGreaterThanOrEqual(outer!.x);
      expect(inner!.x + inner!.width, `${where}: the page buttons end in the table's frame`).toBeLessThanOrEqual(outer!.x + outer!.width);
      expect(await pager.evaluate((el) => el.scrollWidth - el.clientWidth), `${where}: no page button is cut`).toBeLessThanOrEqual(0);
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

test.describe("a table that is wider than a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 844 } });

  test("keeps its page buttons in view while the columns scroll sideways", async ({ page }) => {
    await page.route(/\/api\/auth\/organization\/list/, (route) => route.fulfill({
      json: Array.from({ length: 100 }, (_, index) => ({
        id: `org-${index}`,
        name: `An organization with a rather long name, number ${index}`,
        slug: `organization-with-a-long-address-${index}`,
        parentOrganizationId: null,
        createdAt: "2026-12-01T09:00:00.000Z",
      })),
    }));
    await ready(page, "/admin/organizations");
    test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
    // The page is the app's own and may have made its columns fit.
    await page.addStyleTag({ content: 'main [data-slot="table"] { min-width: 900px }' });
    const frame = page.locator('main [data-slot="data-table"]').first();
    const scroller = frame.locator('[data-slot="table-container"]');
    await expect(frame.locator("tbody tr").nth(1)).toBeVisible();
    await expect.poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth), "this table scrolls sideways").toBeGreaterThan(0);
    // Where each page button is in the frame, which clips what is outside it.
    const places = (): Promise<{ left: number; right: number }[]> => frame.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll<HTMLElement>('nav button, [role="navigation"] button')]
        .filter((button) => button.offsetWidth > 0)
        .map((button) => button.getBoundingClientRect())
        .map(({ left, right }) => ({ left: Math.round(left - box.left), right: Math.round(box.right - right) }));
    });
    const before = await places();
    expect(before.length, "previous, first, last and next").toBeGreaterThanOrEqual(4);
    for (const place of before) expect(Math.min(place.left, place.right), "a page button is cut").toBeGreaterThanOrEqual(0);
    await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    expect(await places(), "the page buttons moved with the columns").toEqual(before);
    const last = frame.getByRole("button", { name: /^Page \d+$/ }).last();
    const name = (await last.getAttribute("aria-label")) ?? "";
    await last.click();
    await expect(frame.locator('[aria-current="page"]')).toHaveAccessibleName(name);
  });
});

test.describe("an empty table on a phone", () => {
  test.use({ hasTouch: true, isMobile: true });

  /** How far the words of the only cell are inside the table's frame, at each side. */
  async function margins(list: Locator): Promise<{ words: string; left: number; right: number }> {
    const cell = list.locator("tbody td");
    await expect(cell).toHaveCount(1);
    return cell.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const words = [...range.getClientRects()].filter((box) => box.width > 0);
      const frame = (el.closest('[data-slot="data-table"]') ?? el).getBoundingClientRect();
      return {
        words: el.textContent?.trim() ?? "",
        left: Math.min(...words.map((box) => box.left)) - frame.left,
        right: frame.right - Math.max(...words.map((box) => box.right)),
      };
    });
  }

  async function expectWhole(list: Locator): Promise<void> {
    const { words, left, right } = await margins(list);
    expect(left, `"${words}" starts inside the table`).toBeGreaterThanOrEqual(0);
    expect(right, `"${words}" ends inside the table`).toBeGreaterThanOrEqual(0);
  }

  for (const width of [390, 320]) {
    for (const locale of ["en", "ko"] as const) {
      test.describe(`${width}px in ${locale}`, () => {
        test.beforeEach(async ({ page, context, baseURL }) => {
          await page.setViewportSize({ width, height: 844 });
          await context.addCookies([{ name: "locale", value: locale, url: baseURL ?? "http://localhost:5001" }]);
        });

        // Five columns that a phone does not hide: the headers alone are wider than it.
        test("shows its whole message under headers that are wider than the screen", async ({ page }) => {
          await page.route(/\/api\/auth\/organization\/list/, (route) => route.fulfill({ json: [] }));
          await ready(page, "/admin/organizations");
          test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
          const table = page.locator('main [data-slot="data-table"]').first();
          await expectWhole(table);
          await table.locator('[data-slot="table-container"]').evaluate((el) => { el.scrollLeft = el.scrollWidth; });
          await expectWhole(table);
        });

        // The longest messages are the notifier's; its tab is there only with that module.
        test("wraps a long message", async ({ page }) => {
          await page.route(/\/api\/admin\/notifier\/(rules|targets|deliveries)/, (route) =>
            route.fulfill({ json: { rules: [], targets: [], deliveries: [] } }));
          await ready(page, "/admin/settings");
          const tab = page.locator('[role="tab"][data-value="notifications"]');
          test.skip((await tab.count()) === 0, "The notifier module is not installed");
          await tab.click();
          const inner = page.getByTestId("notifier-settings").getByRole("tab");
          for (const list of ["notify-targets", "notify-rules", "notify-deliveries"]) {
            for (const choice of await inner.all()) {
              await choice.click();
              if (await page.getByTestId(list).isVisible()) break;
            }
            await expectWhole(page.getByTestId(list));
          }
        });
      });
    }
  }
});

test("row details stay hidden where the columns show", async ({ page }) => {
  await ready(page, "/admin/sessions");
  test.skip(!(await usesSharedDesign(page)), NOT_PORTED);
  await expect(page.locator('main tbody tr').first()).toBeVisible();
  await expect(page.locator('main [data-testid="row-details"]').first()).toBeHidden();
});
