import { expect, test } from "@playwright/test";
import { ADMIN } from "../helpers/accounts";
import { ready } from "../helpers/hydration";
import { usesSharedDesign } from "../helpers/admin-design";

// admin storageState (project default). The Audit log page is gated by the
// audit-log module; skip when it isn't installed in the generated app.
test("admin can view audit entries when the module is installed", async ({ page }) => {
  await ready(page, "/admin");
  const auditNav = page.getByRole("link", { name: "Audit log" });
  test.skip((await auditNav.count()) === 0, "audit-log module not installed");

  await auditNav.click();
  await expect(page).toHaveURL(/\/admin\/audit/);
  await expect(page.getByRole("heading", { name: "Audit log" })).toBeVisible();
  // Seed sign-ins are audited, so the log has entries. Which entry comes first depends on
  // the app (its own events are newer), so this checks that one is shown, not which.
  const firstAction = page.getByRole("table", { name: "Audit log" }).locator("tbody tr").first().locator("td:nth-child(3)");
  await expect(firstAction).toBeVisible();
  await expect(firstAction).not.toHaveText("");
});

test("admin filters the audit log on the server", async ({ page }) => {
  await ready(page, "/admin/audit");
  const table = page.getByRole("table", { name: "Audit log" });
  test.skip((await page.getByRole("link", { name: "Audit log" }).count()) === 0, "audit-log module not installed");
  // A ported page names the action and keeps its code as quiet secondary text;
  // an owned page from before the shared design shows the code alone.
  const ported = await usesSharedDesign(page);
  const signedIn = ported ? "Signed in" : "auth.login";
  // Filter first: an app's own events can push every sign-in off the first page.
  await expect(table.getByRole("row").nth(1)).toBeVisible();

  await page.locator('[data-slot="table-toolbar"] [role="group"] button[data-slot="select-trigger"]').first().click(); // Action filter
  await page.getByRole("option", { name: signedIn, exact: true }).click();
  await page.locator("#toolbar-search").fill(ADMIN.email);
  const filtered = page.waitForResponse((response) =>
    response.url().includes("/api/audit-logs?") &&
    response.url().includes("action=auth.login") &&
    response.url().includes("actor=admin%40example.com"),
  );
  await page.getByRole("button", { name: "Search", exact: true }).click();
  expect((await filtered).ok()).toBeTruthy();

  const actions = table.locator("tbody tr td:nth-child(3)");
  if (ported) {
    await expect(actions.first()).toContainText("Signed in");
    for (const code of await actions.getByTestId("audit-action-code").allInnerTexts()) expect(code).toBe("auth.login");
    expect(await actions.getByTestId("audit-action-code").count()).toBe(await actions.count());
  } else {
    for (const text of await actions.allInnerTexts()) expect(text).toBe("auth.login");
  }
  await expect(table.getByText(ADMIN.email).first()).toBeVisible();
});

test("admin pages through the audit log", async ({ page }) => {
  await ready(page, "/admin/audit");
  const table = page.getByRole("table", { name: "Audit log" });
  test.skip((await page.getByRole("link", { name: "Audit log" }).count()) === 0, "audit-log module not installed");
  await expect(table.getByRole("row").nth(1)).toBeVisible();
  // The pager is below the table, inside the same frame.
  const frame = page.locator('[data-slot="data-table"]').filter({ has: table });
  const next = frame.getByRole("button", { name: /next/i });
  test.skip(await next.isDisabled(), "a single page of audit entries");

  const firstPage = await table.locator("tbody tr").first().innerText();
  const pageTwo = page.waitForResponse((response) =>
    response.url().includes("/api/audit-logs?") && response.url().includes("cursor="),
  );
  await next.click();
  expect((await pageTwo).ok()).toBeTruthy();
  // The page button holds its translated name ("Page 2") in a visually hidden span,
  // so check the accessible name rather than the text content.
  await expect(frame.locator('[aria-current="page"]')).toHaveAccessibleName(/\b2\b/);
  expect(await table.locator("tbody tr").first().innerText()).not.toBe(firstPage);
});
