import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

const AT = "2026-12-16T03:00:00Z";
const row = (id: string, name: string, changed: Record<string, unknown> = {}) => ({
  id, organizationId: "personal:owner", ownerId: "owner", ownerName: "Owner", name, description: "", enabled: true, enabledAt: AT, paused: null, heldRuns: 0, currentVersion: 1, triggerType: "trigger.schedule", webhook: null,
  concurrencyGroup: null, lastRun: null, lastCheckedAt: null, createdAt: AT, updatedAt: AT, ...changed,
});
const PAUSED = { enabled: false, enabledAt: null, paused: { at: "2026-12-16T03:20:00Z", runId: "run-9", reason: "Ship it: exit code 1" }, heldRuns: 2 };

/** The server's half: what the page was loaded with, and what the list answers now. `hold` keeps an answer back. */
async function open(page: Page, query: string, part = "list") {
  const server = { rows: [row("w1", "Deploy the customer portal"), row("w2", "Nightly clean-up")], loads: 0, reads: 0, switched: [] as unknown[], hold: null as Promise<void> | null };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/test/list") {
      server.loads += 1;
      return route.fulfill({ json: { workflows: server.rows, state: "ok", runsEnabled: true, activeCount: 0, canManage: true, user: { id: "owner", name: "Owner", role: "user" } } });
    }
    if (path === "/api/workflows" && request.method() === "GET") {
      server.reads += 1;
      const rows = server.rows;
      await server.hold;
      return route.fulfill({ json: { workflows: rows } });
    }
    if (request.method() === "GET") return route.fulfill({ json: { runs: [], approvals: [], total: 0 } });
    server.switched.push([request.method(), path]);
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=${part}&${query}`);
  await expect(page.getByRole("link", { name: "Nightly clean-up" })).toBeVisible();
  return server;
}
const announce = (page: Page) => page.evaluate(() => void dispatchEvent(new Event("workflows-changed")));
const switches = (page: Page) => page.getByTestId("workflow-row-enabled");

for (const [width, height, query] of [[1440, 900, "lang=en"], [390, 844, "lang=ko"], [1440, 900, "lang=en&dark"]] as const) {
  test(`[TC-PDWEB-481] an open list shows a workflow that paused itself, without a reload (${width} ${query})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const server = await open(page, query);
    await expect(switches(page).first()).toBeChecked();
    server.rows = [row("w1", "Deploy the customer portal", PAUSED), row("w2", "Nightly clean-up")];
    await announce(page);
    await expect(switches(page).first()).not.toBeChecked();
    await expect(page.getByTestId("part")).toContainText("Ship it: exit code 1");
    await expect(switches(page).last()).toBeChecked();
    expect([server.loads, server.reads, server.switched]).toEqual([1, 1, []]);
    expect(await clipped(page, "[data-testid=workflow-row-paused]")).toEqual([]);
    await shot(page, `list-paused-${width}-${query.replace(/[^a-z]/g, "-")}`);
    // Switched on by somebody else: the list says that as well.
    server.rows = [row("w1", "Deploy the customer portal"), row("w2", "Nightly clean-up")];
    await announce(page);
    await expect(switches(page).first()).toBeChecked();
    await expect(page.getByTestId("part")).not.toContainText("Ship it: exit code 1");
  });
}

test("[TC-PDWEB-481] an answer that was out when the list's own switch was pressed is dropped, and the next one is shown", async ({ page }) => {
  const server = await open(page, "lang=en");
  const first = page.getByTestId("workflow-row-name").first();
  let answer = (): void => undefined;
  server.hold = new Promise((done) => (answer = done));
  server.rows = [row("w1", "From before the press"), row("w2", "Nightly clean-up")];
  await announce(page);
  await expect.poll(() => server.reads).toBe(1);
  await switches(page).first().click();
  await expect.poll(() => server.switched.length).toBe(1);
  const came = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/workflows");
  answer();
  await (await came).finished();
  await page.evaluate(() => new Promise((next) => setTimeout(next, 100)));
  await expect(first).toHaveText("Deploy the customer portal");
  server.hold = null;
  server.rows = [row("w1", "From after the press", { enabled: false }), row("w2", "Nightly clean-up")];
  await announce(page);
  await expect(first).toHaveText("From after the press");
  await expect(switches(page).first()).not.toBeChecked();
});

test("[TC-PDWEB-481] the list beside an open workflow says so as well", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await open(page, "lang=en&list-open", "list-column");
  const state = page.locator("[data-pdmux-workflow=w1] [data-pdmux-workflow-state]");
  await expect(state).toHaveAttribute("data-pdmux-workflow-state", "never");
  server.rows = [row("w1", "Deploy the customer portal", PAUSED), row("w2", "Nightly clean-up")];
  await announce(page);
  await expect(state).toHaveAttribute("data-pdmux-workflow-state", "off");
  expect(await clipped(page)).toEqual([]);
  await shot(page, "list-column-paused");
});
