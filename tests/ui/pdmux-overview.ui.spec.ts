import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockHost, type MockHost } from "../helpers/fleet";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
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
// A reading, so home draws its two meters; a host without one draws none (TC-PDWEB-103).
const LOAD = { cpuPct: 36, memPct: 62, diskPct: 40, memUsedBytes: null, memTotalBytes: null, diskUsedBytes: null, diskTotalBytes: null, swapPct: null, swapUsedBytes: null, swapTotalBytes: null };
const BUILD = mockHost("overview-build", {
  sortOrder: 0,
  resource: LOAD,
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

const approval = (id: string, title: string, options: string[]) => ({
  stepId: `00000000-0000-4000-8000-${id.padStart(12, "0")}`,
  runId: `00000000-0000-4000-8000-${id.padStart(12, "5")}`,
  workflowId: "00000000-0000-4000-8000-000000000300",
  workflowName: "Pre-deploy check",
  nodeId: "ask",
  kind: "step",
  title,
  message: "Applies main's three changes.",
  options: options.map((label) => ({ id: label.toLowerCase(), label })),
  ownerName: "e2e",
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  deadlineAt: null,
});

/** Mocked approvals (`null`: the read fails); the answers given are recorded, nothing is decided. */
async function withApprovals(page: Page, list: unknown[] | null): Promise<string[]> {
  const answered: string[] = [];
  await page.route("**/api/workflows/approvals", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    // An answered approval is gone from the next read, as on the server.
    const left = list?.filter((item) => !answered.some((answer) => answer.startsWith(`${(item as { stepId: string }).stepId}:`)));
    return left ? route.fulfill({ json: { approvals: left } }) : route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL", message: "x", statusCode: 500 } } });
  });
  await page.route("**/api/workflows/approvals/*", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    answered.push(`${route.request().url().split("/").pop()}:${(route.request().postDataJSON() as { option: string }).option}`);
    return route.fulfill({ json: { stepId: "s", option: "o", runId: "r" } });
  });
  await page.route("**/api/workflows/runs**", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { runs: [] } }) : route.fallback()));
  return answered;
}

test.describe("[TC-PDWEB-063] home", () => {
  test("[TC-PDWEB-108] reads waiting, then running, then hosts; numbers stay quiet; a session opens on the grid", async ({ page }) => {
    await withFleet(page);
    await mockWorkflowsSwitch(page, true);
    await withApprovals(page, [approval("1", "Start the deploy?", ["Continue", "Stop"])]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/");
    const dashboard = page.getByTestId("overview-dashboard");
    await expect(dashboard.locator("[data-pdmux-home-item]")).toHaveCount(2);
    await page.screenshot({ path: test.info().outputPath("home-1440.png") });

    // The managed page header, no way "back to the dashboard", and no number cards.
    await expect(dashboard.locator("[data-slot='page-header'] h1")).toBeVisible();
    await expect(dashboard.locator("[data-slot='page-header'] a")).toHaveCount(0);
    await expect(dashboard.locator("[data-testid^='overview-kpi']")).toHaveCount(0);

    const probe = await dashboard.evaluate((main) => {
      const top = (selector: string) => main.querySelector(selector)!.getBoundingClientRect().top;
      const size = (el: Element | null) => (el ? parseFloat(getComputedStyle(el).fontSize) : 0);
      const firstWaiting = main.querySelector("[data-pdmux-home-item] [data-pdmux-home-title]");
      const numbers = [...main.querySelectorAll<HTMLElement>("*")].filter((el) => el.children.length === 0 && /\d/.test(el.textContent ?? "") && el.getClientRects().length);
      return {
        order: [top("[data-testid='overview-needs']"), top("[data-testid='overview-terminals']"), top("[data-testid='overview-hosts']")],
        hostsLeft: main.querySelector("[data-testid='overview-hosts']")!.getBoundingClientRect().left,
        sessionsLeft: main.querySelector("[data-testid='overview-terminals']")!.getBoundingClientRect().left,
        firstWaiting: size(firstWaiting),
        biggestNumber: Math.max(...numbers.map((el) => size(el))),
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    // Waiting first; sessions and hosts below it, side by side.
    expect(probe.order[0]).toBeLessThan(probe.order[1]!);
    expect(probe.order[1]).toBe(probe.order[2]);
    expect(probe.hostsLeft).toBeGreaterThan(probe.sessionsLeft);
    // The number cards this replaced put the fleet's counts above everything waiting (2026-12 review).
    expect(probe.biggestNumber, "a number is louder than the first waiting item").toBeLessThanOrEqual(probe.firstWaiting);
    expect(probe.overflow).toBe(0);

    // Running: working, then done, then idle, each row with its phase.
    const sessions = page.getByTestId("overview-terminals");
    expect(await sessions.locator("[data-pdmux-home-group]").evaluateAll((groups) => groups.map((group) => (group as HTMLElement).dataset.pdmuxHomeGroup))).toEqual(["working", "idle"]);
    await expect(sessions.locator("[data-pdmux-home-session]")).toHaveText([/ov-busy/, /ov-shell/]);

    // The gone host: in the hosts section saying what is wrong, with one action; in no count.
    const gone = page.locator("[data-pdmux-home-host='overview-down']");
    await expect(gone).toHaveAttribute("data-pdmux-issue", "offline");
    await expect(gone.getByTestId("home-host-link")).toHaveAttribute("href", `/hosts/${String(DOWN.id)}`);
    await expect(page.getByTestId("overview-needs-count")).toHaveText("2");
    await expect(page.locator("[data-pdmux-home-host='overview-build'] [data-pdmux-home-load]")).toHaveCount(2);

    // A waiting session opens on the grid. The mocked host is not this account's, so the layout
    // that would now hold it is not saved.
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
    await page.getByTestId("home-session-open").click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "ov-waiting" })).toHaveCount(1);
  });

  test("[TC-PDWEB-109] an approval is answered on home through the approval card's steps; two answers shown, the rest behind more", async ({ page }) => {
    await withFleet(page);
    await mockWorkflowsSwitch(page, true);
    const answered = await withApprovals(page, [approval("2", "Which branch?", ["main", "release", "hotfix"])]);
    await page.setViewportSize({ width: 1280, height: 900 });
    await ready(page, "/");
    const item = page.locator("[data-pdmux-home-item='approval']");
    await expect(item.getByTestId("home-approval-option")).toHaveText(["main", "release"]);
    await item.getByTestId("home-approval-more").click();
    await expect(page.locator("[role='menuitem'][data-option='hotfix']")).toBeVisible();
    await page.keyboard.press("Escape");
    await item.getByTestId("home-approval-option").first().click();
    await expect.poll(() => answered).toEqual(["00000000-0000-4000-8000-000000000002:main"]);
    // Answered: the item leaves at once, as on the approval card.
    await expect(item).toHaveCount(0);
  });

  test("[TC-PDWEB-111] says nothing is waiting only when it read that; a failed read says so with Retry", async ({ page }) => {
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [DOWN] }) : route.fallback()));
    await mockWorkflowsSwitch(page, true);
    await withApprovals(page, null);
    await ready(page, "/");
    const needs = page.getByTestId("overview-needs");
    await expect(needs.locator("[data-pdmux-home-state='failed']")).toBeVisible();
    await expect(needs.locator("[data-pdmux-home-state='failed'] button")).toBeVisible();
    // "Nothing is waiting" is a claim: not made while the approvals could not be read.
    await expect(needs.locator("[data-pdmux-home-state='empty']")).toHaveCount(0);

    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [DOWN] }) : route.fallback()));
    await mockWorkflowsSwitch(page, true);
    await withApprovals(page, []);
    await ready(page, "/");
    await expect(needs.locator("[data-pdmux-home-state='empty']")).toBeVisible();
  });

  test("[TC-PDWEB-112] a session's state is one word in the pane head, its list row and home", async ({ page }) => {
    await withFleet(page);
    await mockWorkflowsSwitch(page, false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/");
    const onHome = (await page.locator("[data-pdmux-home-session='ov-busy'] [data-pdmux-phase-word]").textContent())?.trim();
    expect(onHome).toBeTruthy();
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
    await page.locator("[data-pdmux-home-session='ov-busy']").click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "ov-busy" });
    await expect(pane.locator(".pdmux-pane-activity-word")).toHaveText(onHome!);
    await openSidebar(page);
    const host = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${String(BUILD.id)}']`);
    if ((await host.getAttribute("data-pdmux-collapsed")) === "true") await host.locator("[data-pdmux-fold]").click();
    // Four phases, four words, chosen in one place (2026-12 review, b).
    await expect(page.locator("[data-pdmux-sidebar] [data-pdmux-session='ov-busy'] [data-pdmux-phase-word]")).toHaveText(onHome!);
  });
});
