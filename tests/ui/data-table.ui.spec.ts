import { expect, test, type Response } from "@playwright/test";
import { ready } from "../helpers/hydration";

// Sorting via the shared DataTable. Users sorts on the server (manual mode
// refetches GET /admin/users), and the audit log asks the server
// for the other time order — both drive the same clickable headers + aria-sort.
test("users table sorts by a column header (server)", async ({ page }) => {
  await ready(page, "/admin/users");
  const header = page.getByRole("columnheader", { name: /Name/ });
  // Click the sort button *inside* the header — a bare name match collides with
  // the sidebar user button (a "Renamed" account contains "name").
  const sortByName = header.getByRole("button");
  const firstName = (): Promise<string> => page.getByRole("row").nth(1).getByRole("cell").first().innerText();
  const sortedBy = (direction: string): Promise<Response> => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/admin/users" &&
      url.searchParams.get("sortBy") === "name" &&
      url.searchParams.get("sortDirection") === direction;
  });

  const ascending = sortedBy("asc");
  await sortByName.click();
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  await (await ascending).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const asc = await firstName();

  const descending = sortedBy("desc");
  await sortByName.click();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  await (await descending).finished();
  // order flipped
  await expect(page.getByRole("row").nth(1).getByRole("cell").first()).not.toHaveText(asc);
});

test("audit table sorts by time on the server", async ({ page }) => {
  await ready(page, "/admin/audit");
  const table = page.getByRole("table", { name: "Audit log" });
  await expect(table.getByRole("row").nth(1)).toBeVisible();
  test.skip((await table.getByRole("row").count()) < 4, "not enough audit entries");
  const ascending = page.waitForResponse((response) =>
    response.url().includes("/api/audit-logs?") && response.url().includes("order=asc"),
  );
  await table.getByRole("button", { name: "When" }).click(); // default desc -> asc
  await expect(table.getByRole("columnheader", { name: /When/ })).toHaveAttribute("aria-sort", "ascending");
  const entries = (await (await ascending).json()) as Array<{ createdAt: string }>;
  const times = entries.map((entry) => Date.parse(entry.createdAt));
  expect(times).toEqual([...times].sort((left, right) => left - right));
  // Only time can be sorted: the other headers are plain labels.
  await expect(table.getByRole("columnheader", { name: "Action" }).getByRole("button")).toHaveCount(0);
});

test("users table keeps responsive headers and cells aligned", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ready(page, "/admin/users");
  const table = page.getByRole("table", { name: "Users" });
  const visibleHeaders = table.locator("thead th:visible");
  const visibleCells = table.locator("tbody tr").first().locator("td:visible");

  await expect(table.getByRole("columnheader", { name: "Role" })).toBeHidden();
  await expect(table.getByRole("columnheader", { name: "Status" })).toBeHidden();
  await expect(table.getByRole("columnheader", { name: "Joined" })).toBeHidden();
  // While the rows load, the table shows one cell that spans every column.
  await expect(table.locator("tbody tr").first().locator("td:not([colspan])").first()).toBeVisible();
  await expect(visibleCells).toHaveCount(await visibleHeaders.count());
});

test("users table headers show an icon before each label, on the label's line", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ready(page, "/admin/users");
  const table = page.getByRole("table", { name: "Users" });
  await expect(table.locator("tbody tr").first().locator("td:not([colspan])").first()).toBeVisible();
  const headers = table.locator("thead th");
  const firstCells = table.locator("tbody tr").first().locator("td");
  const count = await headers.count();
  let iconCount = 0;

  for (let index = 0; index < count; index += 1) {
    const header = headers.nth(index);
    const text = (await header.innerText()).replace(/\s+/g, " ").trim();
    const icon = header.locator("svg[data-label-icon]");
    // The actions column has no words, so it has no icon either.
    if (!text) {
      await expect(icon).toHaveCount(0);
      continue;
    }
    iconCount += 1;
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute("aria-hidden", "true");
    // The icon adds nothing to the header's name: the label is the whole name.
    await expect(header).toHaveAccessibleName(text);

    const iconBox = await icon.boundingBox();
    const labelBox = await header.evaluate((cell) => {
      const range = document.createRange();
      const words = [cell, ...cell.querySelectorAll("*")]
        .flatMap((element) => [...element.childNodes])
        .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      if (!words) return null;
      range.selectNodeContents(words);
      const rect = range.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
    const cellBox = await firstCells.nth(index).evaluate((cell) => {
      const rect = cell.getBoundingClientRect();
      return { left: rect.left + Number.parseFloat(getComputedStyle(cell).paddingLeft) };
    });
    expect(iconBox && labelBox).toBeTruthy();
    if (!iconBox || !labelBox) continue;
    // 14 px, before the label, centred on the label's single line.
    expect(iconBox.width).toBeCloseTo(14, 0);
    expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(labelBox.x);
    expect(labelBox.height).toBeLessThan(24);
    expect(Math.abs(iconBox.y + iconBox.height / 2 - (labelBox.y + labelBox.height / 2))).toBeLessThanOrEqual(2);
    // The header still starts where its column's cells start.
    expect(Math.abs(iconBox.x - cellBox.left)).toBeLessThanOrEqual(2);
  }
  expect(iconCount).toBe(count - 1);
});
