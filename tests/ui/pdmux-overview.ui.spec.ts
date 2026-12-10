import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockHost, mockMetricHistory, type MockHost } from "../helpers/fleet";
import { openSidebar } from "../helpers/shell";
import { readLayout, seedSoloPane, writeLayout } from "../helpers/pdmux-layout";

/**
 * `/` is the overview dashboard and the terminal grid is `/terminals` (2026-12-10).
 *
 * The grid moved unchanged; what these specs hold is that the move is complete — every way
 * that used to reach the grid still does, the shell's live state survives going between the
 * two — and that the dashboard says what the fleet is doing from the data the shell has.
 */

const now = (): number => Math.floor(Date.now() / 1000);
const BUILD = mockHost("overview-build", {
  sortOrder: 0,
  latestAgentVersion: "1.4.0",
  agentVersionState: "current",
  sessions: [
    { name: "ov-waiting", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000a1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: now() - 600 } },
    { name: "ov-busy", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000a2", attached: 0, windows: 1, activity: { state: "busy", source: "hook", profile: "codex", since: now() - 120 } },
    { name: "ov-shell", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000a3", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
  ],
});
const DOWN = mockHost("overview-down", { sortOrder: 1, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
const FLEET: MockHost[] = [BUILD, DOWN];

async function withFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: FLEET }) : route.fallback()));
}

test.describe("[TC-PDWEB-064] the terminal grid moved to /terminals", () => {
  test("/ is the dashboard, /terminals the grid, and the column names both", async ({ page }) => {
    await ready(page, "/");
    await expect(page.getByTestId("overview-dashboard")).toBeVisible();
    await expect(page.locator("[data-pdmux-grid]")).toHaveCount(0);
    await openSidebar(page);
    await expect(page.getByTestId("shell-nav-dashboard")).toHaveAttribute("aria-current", "page");

    await page.getByTestId("shell-nav-terminals").click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-grid]")).toBeVisible();
    await expect(page.getByTestId("shell-nav-terminals")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("shell-nav-dashboard")).not.toHaveAttribute("aria-current", "page");
  });

  test("a link written for the grid at / still lands on the grid", async ({ page }) => {
    // `gesture` is a query only the grid reads; a bookmark from before the move carries it to `/`.
    await page.goto("/?gesture=1");
    await expect(page).toHaveURL((url) => url.pathname === "/terminals" && url.searchParams.get("gesture") === "1");
    await expect(page.locator("[data-pdmux-grid]")).toBeVisible();
    // Settings queries are the shell's, not the grid's: they still open over `/`.
    await ready(page, "/settings");
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname === "/");
  });

  test("going between the two keeps the shell and loads no document", async ({ page }) => {
    await roundTrip(page, false);
  });

  test("going between the two keeps a live terminal's socket", async ({ page, request }) => {
    const hosts = (await (await request.get("/api/hosts")).json()) as { id: string; online: boolean; enabled: boolean }[];
    const host = hosts.find((candidate) => candidate.online && candidate.enabled);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    const saved = await readLayout(request);
    await seedSoloPane(request, saved, { id: "overview-trip", hostId: host.id, kind: "shell", session: null });
    try {
      await roundTrip(page, true);
    } finally {
      await writeLayout(request, saved);
    }
  });
});

async function roundTrip(page: Page, terminal: boolean): Promise<void> {
  {
    // Every socket, with when it opened and closed. A host whose agent is gone has its
    // socket refused and retried on a backoff whatever the page does; those are not what a
    // round trip is about, so only sockets that were up and STAYED up before it count.
    const sockets: { path: string; host: string | null; opened: number; closed: number | null }[] = [];
    page.on("websocket", (socket) => {
      const url = new URL(socket.url());
      const entry = { path: url.pathname, host: url.searchParams.get("hostId"), opened: Date.now(), closed: null as number | null };
      sockets.push(entry);
      socket.on("close", () => (entry.closed = Date.now()));
    });
    let loads = 0;
    page.on("load", () => (loads += 1));
    await ready(page, "/terminals");
    await openSidebar(page);
    if (terminal) await expect(page.locator("[data-pdmux-surface] .xterm-rows").first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    const shell = page.getByTestId("dashboard-shell");
    await shell.evaluate((element) => ((element as HTMLElement & { __pdmuxMark?: number }).__pdmuxMark = 64));
    const settled = Date.now();
    const live = sockets.filter((socket) => socket.closed === null && settled - socket.opened > 1000);
    if (terminal) expect(live.filter((socket) => socket.path === "/terminal/ws").length, "no terminal was connected to begin with").toBeGreaterThan(0);
    const panes = await page.locator("[data-pdmux-pane]:not([hidden])").count();

    for (let trip = 0; trip < 2; trip += 1) {
      await page.getByTestId("shell-nav-dashboard").click();
      await expect(page.getByTestId("overview-dashboard")).toBeVisible();
      await page.getByTestId("shell-nav-terminals").click();
      await expect(page.locator("[data-pdmux-grid]")).toBeVisible();
    }
    await page.waitForTimeout(1500);

    // The layout holds the relay and the fleet feed; the page under it is all that changed.
    expect(live.filter((socket) => socket.closed !== null).map((socket) => socket.path), "a round trip closed a live socket").toEqual([]);
    const reopened = sockets.filter((socket) => socket.opened >= settled && live.some((before) => before.path === socket.path && before.host === socket.host));
    expect(reopened.map((socket) => socket.path), "a round trip reconnected a live host").toEqual([]);
    expect(loads, "a round trip reloaded the document").toBe(1);
    expect(await shell.evaluate((element) => (element as HTMLElement & { __pdmuxMark?: number }).__pdmuxMark ?? null)).toBe(64);
    await expect(page.locator("[data-pdmux-pane]:not([hidden])")).toHaveCount(panes);
  }
}

test.describe("[TC-PDWEB-063] the overview dashboard", () => {
  test("counts the fleet, lists what needs a person and every session, and opens one on the grid", async ({ page }) => {
    await withFleet(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await ready(page, "/");
    const dashboard = page.getByTestId("overview-dashboard");
    await expect(dashboard.getByTestId("overview-host").filter({ hasText: "overview-down" })).toBeVisible();

    // KPI row: one line of four (or two, without workflows) at 1280, each a number with its parts.
    await expect(page.getByTestId("overview-kpi-hosts-value")).toHaveText("1/2");
    await expect(page.getByTestId("overview-kpi-terminals-value")).toHaveText("3");
    await expect(page.getByTestId("overview-kpi-terminals")).toContainText("1 need you");
    const kpiTops = await page.locator("[data-testid^='overview-kpi-']:not([data-testid$='-value'])").evaluateAll((cards) => cards.map((card) => Math.round(card.getBoundingClientRect().top)));
    expect(new Set(kpiTops).size, "the KPI cards do not share a row at 1280").toBe(1);

    // Needs you: the waiting session and the host that stopped answering, each with its action.
    const needs = page.getByTestId("overview-needs");
    await expect(needs.locator("[data-testid='overview-needs-item'][data-kind='session']")).toContainText("ov-waiting");
    await expect(needs.locator("[data-testid='overview-needs-item'][data-kind='offline']")).toContainText("overview-down");
    await expect(needs.locator("[data-kind='offline'] a")).toHaveAttribute("href", `/hosts/${String(DOWN.id)}`);

    // The session table: every session, the waiting one first, a status word with an icon.
    const table = page.getByTestId("overview-terminals");
    const names = table.getByTestId("overview-session-open");
    await expect(names).toHaveText(["ov-waiting", "ov-busy", "ov-shell"]);
    const status = table.getByTestId("overview-session-status").first();
    await expect(status).toHaveAttribute("data-tone", "attention");
    await expect(status.locator("svg")).toHaveCount(1);
    await table.getByTestId("overview-terminals-filter-free").click();
    await expect(names).toHaveText(["ov-shell"]);
    await table.getByTestId("overview-terminals-filter-all").click();

    // Every card inside the main area: nothing wider than the screen, nothing clipped.
    const overflow = await page.evaluate(() => {
      const main = document.querySelector("[data-testid='overview-dashboard']") as HTMLElement;
      const box = main.getBoundingClientRect();
      const cards = [...main.querySelectorAll("[data-slot='card']")].map((card) => card.getBoundingClientRect());
      return { page: document.documentElement.scrollWidth - innerWidth, main: main.scrollWidth - main.clientWidth, outside: cards.filter((card) => card.left < box.left - 0.5 || card.right > box.right + 0.5).length };
    });
    expect(overflow).toEqual({ page: 0, main: 0, outside: 0 });

    // A session's name opens it on the grid. The mocked host is not this account's, so the
    // layout that would now hold it is not saved.
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
    await names.first().click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-grid]")).toBeVisible();
    await expect(page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "ov-waiting" })).toHaveCount(1);
  });

  test("names each host's state by shape and shows its machine and usage", async ({ page }) => {
    await withFleet(page);
    await ready(page, "/");
    const hosts = page.getByTestId("overview-host");
    await expect(hosts).toHaveCount(2);
    const shapes = await hosts.evaluateAll((items) =>
      items.map((item) => {
        const circle = item.querySelector("[data-testid='reach-dot'] circle") as SVGCircleElement;
        return { state: item.getAttribute("data-state"), fill: getComputedStyle(circle).fill, dash: getComputedStyle(circle).strokeDasharray };
      }),
    );
    expect(shapes[0]).toMatchObject({ state: "online", dash: "none" });
    expect(shapes[0]?.fill).not.toBe("none");
    expect(shapes[1]).toMatchObject({ state: "offline", fill: "none", dash: "none" });
    await expect(hosts.first().getByTestId("overview-host-resources").locator("li")).toHaveCount(4);
    await expect(hosts.first().getByTestId("overview-host-open")).toHaveAttribute("href", `/hosts/${String(BUILD.id)}`);
  });

  test("draws each host's machine history as a line", async ({ page, request }) => {
    // The feed asks for the history of the hosts the server rendered, so the mock borrows
    // the id of a host this account has.
    const real = (await (await request.get("/api/hosts")).json()) as { id: string }[];
    test.skip(real.length === 0, "needs one host in this account's fleet");
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [{ ...BUILD, id: real[0]!.id }] }) : route.fallback()));
    await mockMetricHistory(page);
    await ready(page, "/");
    // The feed's clock is milliseconds and the rows plot seconds: passed through, every sample
    // read as decades old and no line was drawn.
    await expect(page.getByTestId("overview-host-resources").first().locator("[data-pdmux-metric='CPU'] svg path").first()).toBeAttached();
  });
});
