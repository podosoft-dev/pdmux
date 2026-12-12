import { devices, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockHost, type MockHost } from "../helpers/fleet";

/**
 * Hosts that never connected fold into one muted row at the end of the session list (2026-12
 * review, j): on the desktop's list column and in the phone's session sheet. The row says how many
 * and leads to the hosts page with the never-connected filter chosen. A disconnected host that has
 * sessions keeps its own row.
 *
 * TC number pending (requested from the coordinator).
 */
const session = (name: string, id: string) => ({ name, backend: "native", sessionId: `00000000-0000-4000-8000-${id.padStart(12, "0")}`, attached: 0, windows: 1 });
const NEVER = ["fold-new-a", "fold-new-b", "fold-new-c", "fold-new-d"].map((label, index) =>
  mockHost(label, { sortOrder: index, lastSeenAt: null, online: false, connected: false, agentVersion: null, agentVersionState: "unknown" }),
);
const LIVE = mockHost("fold-live", { sortOrder: 10, agentVersion: "1.5.0", agentVersionState: "current", sessions: [session("fold-work", "e1"), session("fold-logs", "e2")] });
const GONE = mockHost("fold-gone", { sortOrder: 11, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), agentVersion: "1.5.0", agentVersionState: "current", sessions: [session("fold-old", "e3")] });
const FLEET: MockHost[] = [...NEVER, LIVE, GONE];

async function fleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: FLEET }) : route.fallback()));
}

async function expectHostsPage(page: Page): Promise<void> {
  await expect(page).toHaveURL((url) => url.pathname === "/hosts" && url.searchParams.get("show") === "never");
  await expect(page.getByTestId("hosts-chip-never")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("hosts-panel").locator("tbody tr")).toHaveCount(NEVER.length);
}

test("never-connected hosts are one row at the end of the list column", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fleet(page);
  await ready(page, "/terminals");
  const list = page.getByTestId("session-list-body");
  const live = list.locator(`[data-pdmux-host='${String(LIVE.id)}']`);
  if ((await live.getAttribute("data-pdmux-collapsed")) === "true") await live.locator("[data-pdmux-fold]").click();
  await expect(list.locator("[data-pdmux-session='fold-work']")).toBeVisible();
  for (const host of NEVER) await expect(list.locator(`[data-pdmux-host='${String(host.id)}']`)).toHaveCount(0);
  // The disconnected host with a session keeps its row.
  await expect(list.locator(`[data-pdmux-host='${String(GONE.id)}']`)).toHaveCount(1);
  const fold = list.getByTestId("session-list-never");
  await expect(fold).toHaveCount(1);
  await expect(fold).toHaveText(`${NEVER.length} hosts never connected`);
  const measured = await page.evaluate(() => {
    const body = document.querySelector("[data-testid='session-list-body']")!.getBoundingClientRect();
    const first = document.querySelector("[data-pdmux-host]")!;
    const row = first.getBoundingClientRect();
    const fold = document.querySelector("[data-testid='session-list-never']")!;
    const hosts = [...document.querySelectorAll("[data-testid='session-list-body'] [data-pdmux-host]")];
    return {
      firstHost: first.getAttribute("data-pdmux-host"),
      firstTop: row.top,
      firstBottom: row.bottom,
      bodyTop: body.top,
      bodyBottom: body.bottom,
      foldAfterHosts: hosts.every((host) => host.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING),
      foldColor: getComputedStyle(fold).color,
      wordsX: fold.querySelector("[data-pdmux-never-words]")!.getBoundingClientRect().x,
      nameX: first.querySelector("[data-pdmux-name]")!.getBoundingClientRect().x,
      mutedColor: getComputedStyle(document.querySelector("[data-pdmux-session-meta], .text-muted-foreground")!).color,
    };
  });
  expect(measured.firstHost, "the first host in the list is not the one with sessions").toBe(String(LIVE.id));
  expect(measured.firstTop).toBeGreaterThanOrEqual(measured.bodyTop - 1);
  expect(measured.firstBottom, "the first host with sessions is not in view").toBeLessThanOrEqual(measured.bodyBottom + 1);
  expect(measured.foldAfterHosts, "the fold row is not at the end").toBe(true);
  expect(measured.foldColor, "the fold row is not muted").toBe(measured.mutedColor);
  // One left edge (ui-changes.md): the row's words start where a host's name does.
  expect(Math.round(measured.wordsX), "the fold row's words do not start at the host names' x").toBe(Math.round(measured.nameX));
  await page.screenshot({ path: test.info().outputPath("never-fold-desktop.png") });
  await fold.click();
  await expectHostsPage(page);
});

test("never-connected hosts are one row at the end of the phone's session sheet", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices["Pixel 7"], baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await fleet(page);
    await ready(page, "/terminals");
    await page.getByTestId("phone-session-button").click();
    const sheet = page.getByTestId("phone-session-sheet");
    await expect(sheet.locator("[data-pdmux-phone-session='fold-work']")).toBeVisible();
    const fold = sheet.getByTestId("session-list-never");
    await expect(fold).toHaveCount(1);
    await expect(fold).toHaveText(`${NEVER.length} hosts never connected`);
    const last = await sheet.getByTestId("phone-session-list").evaluate((list) => list.lastElementChild?.querySelector("[data-testid='session-list-never']") !== null);
    expect(last, "the fold row is not the sheet's last row").toBe(true);
    const box = (await fold.boundingBox())!;
    const edges = await sheet.evaluate((element) => ({
      words: element.querySelector("[data-pdmux-never-words]")!.getBoundingClientRect().x,
      name: element.querySelector("[data-pdmux-phone-session] .truncate")!.getBoundingClientRect().x,
    }));
    expect(Math.round(edges.words), "the fold row's words do not start at the session names' x").toBe(Math.round(edges.name));
    expect(box.height, "the fold row is not a fingertip target").toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: test.info().outputPath("never-fold-phone.png") });
    await fold.click();
    await expectHostsPage(page);
  } finally {
    await context.close();
  }
});
