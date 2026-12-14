import { devices, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockHost, mockUpdate, type MockHost } from "../helpers/fleet";
import { inAnyLanguage, text } from "../helpers/catalogue";

/**
 * [TC-PDWEB-103] Home's hosts follow the session list's rule (2026-12 review): connected first,
 * then disconnected by most recent, and the hosts that never connected fold into one muted last
 * line that opens `/hosts?show=never`. The row is the link to the host; only an update keeps a
 * button. Before this the hosts that never connected came first, one row each, with an
 * "Open host" on every row.
 */
const NEVER = ["home-new-a", "home-new-b", "home-new-c", "home-new-d"].map((label, index) =>
  mockHost(label, { sortOrder: index, lastSeenAt: null, online: false, connected: false, agentVersion: null, agentVersionState: "unknown" }),
);
const LIVE = mockHost("home-live", { sortOrder: 10, agentVersion: "1.5.0", agentVersionState: "current" });
const GONE = mockHost("home-gone", { sortOrder: 11, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), agentVersion: "1.5.0", agentVersionState: "current" });
const FLEET: MockHost[] = [...NEVER, GONE, LIVE];

async function fleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: FLEET }) : route.fallback()));
}

async function expectFold(page: Page, list: ReturnType<Page["locator"]>): Promise<void> {
  for (const host of NEVER) await expect(list.locator(`[data-pdmux-home-host='${String(host.label)}']`)).toHaveCount(0);
  const fold = list.getByTestId("session-list-never");
  await expect(fold).toHaveCount(1);
  await expect(fold).toHaveText(`${NEVER.length} hosts never connected`);
  const last = await list.evaluate((element) => {
    const items = [...element.querySelectorAll("[data-pdmux-home-host], [data-testid='session-list-never']")];
    return items.at(-1)?.getAttribute("data-testid");
  });
  expect(last, "the fold line is not the last line").toBe("session-list-never");
  await expect(list.getByText("Open host")).toHaveCount(0);
  // One left edge: the fold line's words start where the host names do.
  const edges = await list.evaluate((element) => ({
    name: element.querySelector("[data-testid='home-host-link'] .truncate")!.getBoundingClientRect().x,
    words: element.querySelector("[data-pdmux-never-words]")!.getBoundingClientRect().x,
  }));
  expect(Math.round(edges.words), "the fold line's words do not start at the host names' x").toBe(Math.round(edges.name));
  await fold.click();
  await expect(page).toHaveURL((url) => url.pathname === "/hosts" && url.searchParams.get("show") === "never");
}

test("[TC-PDWEB-103] home lists connected hosts first and folds the never-connected", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fleet(page);
  await ready(page, "/");
  const list = page.getByTestId("overview-hosts");
  const rows = list.locator("[data-pdmux-home-host]");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-pdmux-home-host", String(LIVE.label));
  await expect(rows.nth(1)).toHaveAttribute("data-pdmux-home-host", String(GONE.label));
  // A connected host with no reading yet: no meter and no dash, the name and session count stay.
  await expect(rows.nth(0).locator("[data-pdmux-home-load]")).toHaveCount(0);
  await expect(rows.nth(0)).not.toContainText("—");
  await expect(rows.nth(0)).toContainText("0 sessions");
  // The row is the link to its host.
  await expect(rows.nth(1).getByTestId("home-host-link")).toHaveAttribute("href", `/hosts/${String(GONE.id)}`);
  await page.screenshot({ path: test.info().outputPath("home-hosts-1440.png") });
  await expectFold(page, list);
});

test("[TC-PDWEB-103] a phone's home folds the never-connected hosts into one line", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices["Pixel 7"], baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await fleet(page);
    await ready(page, "/");
    const list = page.getByTestId("phone-home-hosts");
    // A phone lists the hosts that want looking at: the disconnected one, not the healthy one.
    await expect(list.locator("[data-pdmux-home-host]")).toHaveCount(1);
    await expect(list.locator("[data-pdmux-home-host]").first()).toHaveAttribute("data-pdmux-home-host", String(GONE.label));
    const box = (await list.getByTestId("session-list-never").boundingBox())!;
    expect(box.height, "the fold line is not a fingertip target").toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: test.info().outputPath("home-hosts-390.png") });
    await expectFold(page, list);
  } finally {
    await context.close();
  }
});

/**
 * [TC-PDWEB-104] A refused update reads the same on home as in the hosts table (2026-12 review):
 * home said "update available" with an Update button for a host whose update the agent had
 * refused, while the table said "update failed" for the same host. Home now draws the table's
 * chip, keeps the button to the host page (where the reason and the next step are), and shows the
 * chip on a phone too, where the "update available" badge is left out.
 */
const REFUSED = mockHost("home-refused", { sortOrder: 0, lastUpdate: mockUpdate(0, 0, { phase: "failed", code: "NO_RESTART_SOURCE", targetVersion: "1.5.0" }) });
const OUTDATED = mockHost("home-outdated", { sortOrder: 1 });
const CURRENT = mockHost("home-current", { sortOrder: 2, agentVersion: "1.5.0", agentVersionState: "current" });
const failedWord = inAnyLanguage((language) => text(language, "dash.agent.chip.failed"), { exact: true });
const availableWord = inAnyLanguage((language) => text(language, "overview.home.updateAvailable"));

async function updateFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [REFUSED, OUTDATED, CURRENT] }) : route.fallback()));
}

const height = async (row: ReturnType<Page["locator"]>): Promise<number> => Math.round((await row.boundingBox())!.height);

test("[TC-PDWEB-104] home says a refused update failed, as the hosts table does", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await updateFleet(page);
  await ready(page, "/");
  const list = page.getByTestId("overview-hosts");
  const row = (host: MockHost) => list.locator(`[data-pdmux-home-host='${String(host.label)}']`);
  await expect(row(REFUSED).getByTestId("home-host-update-failed")).toHaveText(failedWord);
  await expect(row(REFUSED)).not.toContainText(availableWord);
  await expect(row(REFUSED).getByTestId("home-host-action")).toHaveAttribute("href", `/hosts/${String(REFUSED.id)}`);
  await expect(row(OUTDATED)).toContainText(availableWord);
  await expect(row(OUTDATED).getByTestId("home-host-update-failed")).toHaveCount(0);
  await expect(row(CURRENT).getByTestId("home-host-update-failed")).toHaveCount(0);
  await expect(row(CURRENT)).not.toContainText(availableWord);
  expect(await height(row(REFUSED)), "the refused row grew").toBeLessThanOrEqual((await height(row(OUTDATED))) + 1);
  // Measured before (2026-12-13): the session count wrapped to two lines in English and grew the row.
  expect(await height(row(CURRENT)), "the current row grew").toBeLessThanOrEqual((await height(row(OUTDATED))) + 1);
  await page.screenshot({ path: test.info().outputPath("home-refused-1440.png") });
});

test("[TC-PDWEB-104] a phone's home shows the failed chip too", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices["Pixel 7"], baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await updateFleet(page);
    await ready(page, "/");
    const list = page.getByTestId("phone-home-hosts");
    const row = (host: MockHost) => list.locator(`[data-pdmux-home-host='${String(host.label)}']`);
    await expect(row(REFUSED).getByTestId("home-host-update-failed")).toBeVisible();
    await expect(row(REFUSED).getByTestId("home-host-update-failed")).toHaveText(failedWord);
    await expect(row(REFUSED).getByTestId("home-host-action")).toBeVisible();
    await expect(row(OUTDATED).getByTestId("home-host-update-failed")).toHaveCount(0);
    expect(await height(row(REFUSED)), "the refused row grew").toBeLessThanOrEqual((await height(row(OUTDATED))) + 1);
    await page.screenshot({ path: test.info().outputPath("home-refused-390.png") });
  } finally {
    await context.close();
  }
});
