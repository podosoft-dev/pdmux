import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockHost, type MockHost } from "../helpers/fleet";
import { openSidebar } from "../helpers/shell";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";

/**
 * The terminal page's list column at desktop widths (2026-12 redesign, B): the sessions are the
 * rows, the ones that need a person come first, and a host is a 28px head with two load bars.
 *
 * Measured before (2026-12-12, 1440×900): the column was a host tree with the sessions folded
 * under each host and a 208px host panel at its foot; with four panes on the grid the tree marked
 * no session at all, so nothing said which session typing reached.
 */

const now = (): number => Math.floor(Date.now() / 1000);
/** Load the list draws as two bars. */
const LOAD = { cpuPct: 36, memPct: 92, diskPct: 40, memUsedBytes: null, memTotalBytes: null, diskUsedBytes: null, diskTotalBytes: null, swapPct: null, swapUsedBytes: null, swapTotalBytes: null };
const BUILD = mockHost("column-build", {
  sortOrder: 0,
  resource: LOAD,
  sessions: [
    { name: "col-waiting", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: now() - 600 } },
    { name: "col-busy", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c2", attached: 0, windows: 1, activity: { state: "busy", source: "hook", profile: "codex", since: now() - 120 } },
    { name: "col-shell", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c3", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
  ],
});
const QUIET = mockHost("column-quiet", {
  sortOrder: 2,
  resource: LOAD,
  sessions: [{ name: "col-logs", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c4", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } }],
});
const DOWN = mockHost("column-down", { sortOrder: 1, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });

/** The mocked hosts are not this account's, so nothing the column does to them is saved. */
async function withFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [BUILD, DOWN, QUIET] satisfies MockHost[] }) : route.fallback()));
  await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
}

async function expand(page: Page, hostId: string): Promise<void> {
  const row = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${hostId}']`);
  if ((await row.getAttribute("data-pdmux-collapsed")) === "true") await row.locator("[data-pdmux-fold]").click();
  await expect(row).toHaveAttribute("data-pdmux-collapsed", "false");
}

/**
 * An empty four-cell grid. The cells are filled by clicking the list: a saved cell on a mocked host
 * would be dropped when the server reads the layout, because that host is not in its fleet.
 */
function emptyGrid(): Record<string, unknown> {
  return { mode: "split4", page: 0, zoomId: null, sidebarOpen: true, slots: [], focusId: null };
}

test.describe("[TC-PDWEB-081] the list column holds the sessions", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    saved = await readLayout(request);
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), ...emptyGrid() } });
    await withFleet(page);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("the waiting session comes first, every line starts at the name's x, and one row is selected", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    await expand(page, BUILD.id as string);
    await expand(page, QUIET.id as string);
    const list = page.locator("[data-pdmux-sidebar]");
    await expect(list.locator("[data-pdmux-session]")).toHaveCount(4);
    // Two sessions on the grid; the second click leaves its pane focused.
    await list.locator("[data-pdmux-session='col-busy']").click();
    await list.locator("[data-pdmux-session='col-waiting']").click();
    await expect(list.locator("[data-pdmux-pane-number]")).toHaveCount(2);
    await list.screenshot({ path: test.info().outputPath("session-list.png") });

    const probe = await page.evaluate(() => {
      const list = document.querySelector("[data-pdmux-sidebar]")!;
      const box = (el: Element | null) => el?.getBoundingClientRect() ?? null;
      const textX = (el: Element | null): number => {
        if (!el) return -1;
        const range = document.createRange();
        range.selectNodeContents(el);
        return Math.round(range.getBoundingClientRect().left);
      };
      const sessions = [...list.querySelectorAll("[data-pdmux-session]")];
      return {
        order: sessions.map((row) => row.getAttribute("data-pdmux-session")),
        firstGroup: list.querySelector("[data-testid='session-list-body'] > section")?.getAttribute("data-testid") ?? null,
        selected: sessions.filter((row) => row.getAttribute("data-pdmux-selected") === "true").map((row) => row.getAttribute("data-pdmux-session")),
        panes: Object.fromEntries(sessions.map((row) => [row.getAttribute("data-pdmux-session"), row.querySelector("[data-pdmux-pane-number]")?.getAttribute("data-pdmux-pane-number") ?? null])),
        nameX: sessions.map((row) => textX(row.querySelector("[data-pdmux-session-name]"))),
        metaX: sessions.map((row) => textX(row.querySelector("[data-pdmux-session-meta]"))).filter((x) => x >= 0),
        hostX: [...list.querySelectorAll("[data-pdmux-host] [data-pdmux-name]")].map((name) => textX(name)),
        rowHeights: sessions.slice(1).map((row) => Math.round(box(row)!.height)),
        headHeights: [...list.querySelectorAll("[data-pdmux-fold]")].map((head) => Math.round(box(head)!.height)),
        bars: [...list.querySelectorAll("[data-pdmux-load] > span[aria-hidden]")].map((bar) => [Math.round(box(bar)!.width), Math.round(box(bar)!.height)]),
        width: Math.round(box(list)!.width),
      };
    });
    expect(probe.width).toBe(232);
    expect(probe.firstGroup, "the waiting sessions are not the first group").toBe("session-list-attention");
    expect(probe.order[0]).toBe("col-waiting");
    // Once: the waiting session left its host's group.
    expect(probe.order.filter((name) => name === "col-waiting")).toHaveLength(1);
    expect(probe.selected, "the selection is not the focused pane's session alone").toEqual(["col-waiting"]);
    expect(probe.panes).toMatchObject({ "col-busy": "1", "col-waiting": "2", "col-shell": null });
    const x = probe.nameX[0]!;
    for (const [name, at] of [...probe.nameX.map((v, i) => [`session ${probe.order[i]}`, v] as const), ...probe.metaX.map((v) => ["second line", v] as const), ...probe.hostX.map((v) => ["host name", v] as const)]) {
      expect(Math.abs(at - x), `${name} starts at ${at}, the names at ${x}`).toBeLessThanOrEqual(1);
    }
    expect(new Set(probe.rowHeights)).toEqual(new Set([30]));
    expect(new Set(probe.headHeights)).toEqual(new Set([28]));
    // BUILD and QUIET report load; DOWN is offline and draws no bars.
    // Bars are at most 28×4 and narrow before a host's name loses a letter (TC-PDWEB-086).
    expect(probe.bars).toHaveLength(4);
    for (const [w, h] of probe.bars) {
      expect(w).toBeGreaterThan(0);
      expect(w).toBeLessThanOrEqual(28);
      expect(h).toBe(4);
    }
  });

  test("search narrows to the matching sessions; the host's ⋯ shows on hover", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    const list = page.locator("[data-pdmux-sidebar]");
    const menu = list.locator(`[data-pdmux-host='${BUILD.id}'] [data-pdmux-host-menu]`);
    expect(await menu.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
    await list.locator(`[data-pdmux-host='${BUILD.id}'] [data-pdmux-fold]`).hover();
    await expect.poll(() => menu.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");

    await page.getByTestId("session-list-search").fill("logs");
    await expect(list.locator("[data-pdmux-session]")).toHaveCount(1);
    await expect(list.locator("[data-pdmux-session='col-logs']")).toBeVisible();
    await page.getByTestId("session-list-search").fill("");
    await expect(list.locator("[data-pdmux-session='col-waiting']")).toBeVisible();
  });
});

test.describe("[TC-PDWEB-065] a host in the list column", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await withFleet(page);
  });

  test("a row says its state by shape and what waits; its sessions open on the grid", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    const build = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${BUILD.id}']`);
    const down = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${DOWN.id}']`);
    await expect(build.getByTestId("reach-dot")).toHaveAttribute("data-reach", "online");
    await expect(down.getByTestId("reach-dot")).not.toHaveAttribute("data-reach", "online");
    await expect(build.locator("[data-pdmux-needs]")).toHaveText("1");
    await expect(build.locator("[data-pdmux-fold]")).toHaveAccessibleName(/column-build/);
    // A name the column truncates is whole on hover. The cards carried a title; the first
    // Sidebar rows dropped it, and only the desktop release smoke (TC-PDDESKTOP-017) noticed.
    await expect(build.locator("[data-pdmux-name]")).toHaveAttribute("title", "column-build");

    await expand(page, BUILD.id as string);
    // The waiting session is in the top group; the host keeps the other two.
    const sessions = build.locator("[data-pdmux-item='session']");
    await expect(sessions).toHaveCount(2);
    const all = page.locator("[data-pdmux-sidebar] [data-pdmux-item='session']");
    expect(await all.evaluateAll((nodes) => nodes.map((node) => node.tagName))).toEqual(["BUTTON", "BUTTON", "BUTTON"]);
    // Each session's own name, whatever order the column sorts them in.
    expect(await sessions.evaluateAll((nodes) => nodes.map((node) => [node.querySelector("[data-pdmux-session-name]")?.textContent?.trim(), node.querySelector("[data-pdmux-session-name]")?.getAttribute("title")])))
      .toEqual(expect.arrayContaining([["col-busy", "col-busy"], ["col-shell", "col-shell"]]));

    await all.filter({ hasText: "col-waiting" }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "col-waiting" })).toHaveCount(1);
  });

  test("the ⋯ menu moves a host and leads to its settings", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    const order = (): Promise<(string | null)[]> =>
      page.locator("[data-pdmux-sidebar] [data-pdmux-host]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-pdmux-host")));
    expect(await order()).toEqual([BUILD.id, DOWN.id, QUIET.id]);

    const build = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${BUILD.id}']`);
    await build.hover();
    await build.locator("[data-pdmux-host-menu]").click();
    await expect(page.getByTestId("host-menu-up")).toHaveAttribute("data-disabled", "");
    await page.getByTestId("host-menu-down").click();
    await expect.poll(order).toEqual([DOWN.id, BUILD.id, QUIET.id]);

    await build.hover();
    await build.locator("[data-pdmux-host-menu]").click();
    await page.getByTestId("host-menu-settings").click();
    // The host's page (2026-12 redesign; it was a dialog over the page it was asked from).
    await expect(page).toHaveURL((url) => url.pathname === `/hosts/${BUILD.id}`);
    await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
  });
});

test.describe("[TC-PDWEB-082] the host page holds the numbers behind the list's bars", () => {
  test("a host's page shows its four readings", async ({ page }) => {
    // A real host: the page reads the host from the API, which a mocked fleet does not reach.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    // A connected one that has reported a reading: a host without one, or a disconnected one, draws
    // no readings at all (TC-PDWEB-104).
    const hosts = (await (await page.request.get("/api/hosts")).json()) as { id: string; online: boolean; resource: { cpuPct: number | null } | null }[];
    const reporting = hosts.find((host) => host.online && typeof host.resource?.cpuPct === "number");
    test.skip(!reporting, "no connected host on this stack has reported a reading");
    await page.goto(`/hosts/${reporting!.id}`);
    const readings = page.getByTestId("host-page").getByTestId("host-usage-resources").locator(":scope > li");
    await expect(readings).toHaveCount(4);
    const heights = await readings.evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height)));
    expect(heights.every((height) => height > 0), `a reading is ${heights.join("/")}px tall`).toBe(true);
    await expect(readings.first()).toContainText("CPU");
  });
});

test.describe("[TC-PDWEB-083] a session row's actions", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withFleet(page);
  });

  test("⋯ shows on hover, renames in place without moving the row, and asks before ending a session", async ({ page }) => {
    const renames: unknown[] = [];
    let refuse = false;
    await page.route("**/api/terminal/*/sessions/rename", async (route) => {
      renames.push(route.request().postDataJSON());
      if (refuse) {
        return route.fulfill({ status: 409, json: { success: false, error: { code: "SESSION_EXISTS", message: "SESSION_EXISTS", statusCode: 409, path: "/terminal", timestamp: new Date().toISOString() } } });
      }
      return route.fulfill({ json: { name: "col-renamed" } });
    });
    await ready(page, "/terminals");
    await openSidebar(page);
    await expand(page, BUILD.id as string);
    const list = page.locator("[data-pdmux-sidebar]");
    const row = list.locator("[data-pdmux-session='col-shell']");
    const menu = list.locator("[data-pdmux-session-menu='col-shell']");
    // The button stands on a ground of its own, and the two come and go together.
    const opacity = (): Promise<number> => menu.evaluate((el) => Number(getComputedStyle(el).opacity) * Number(getComputedStyle(el.parentElement!).opacity));
    expect(await opacity()).toBe(0);
    const before = await row.boundingBox();
    await row.hover();
    await expect.poll(opacity).toBe(1);
    // Inside the row, at its end.
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(before!.x + before!.width + 0.5);
    expect(menuBox.y).toBeGreaterThanOrEqual(before!.y - 0.5);
    await page.screenshot({ path: test.info().outputPath("row-hover.png"), clip: { x: 56, y: 0, width: 232, height: 300 } });

    await menu.click();
    await expect(page.getByTestId("session-menu").getByRole("menuitem")).toHaveText([/Rename session/, /Open in a pane/, /Show output/, /^Chat/, /Open in a new window/, /Terminate session/]);
    await page.getByTestId("session-menu-rename").click();
    const input = page.getByTestId("session-list-rename-input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("col-shell");
    const form = list.locator("[data-pdmux-session-rename='col-shell']");
    const editing = (await form.boundingBox())!;
    expect(Math.round(editing.height), "the row changed height while renaming").toBe(Math.round(before!.height));
    expect(Math.round(editing.y)).toBe(Math.round(before!.y));
    const field = (await input.boundingBox())!;
    expect(field.y >= editing.y - 0.5 && field.y + field.height <= editing.y + editing.height + 0.5, "the name field spills out of its row").toBe(true);
    await page.screenshot({ path: test.info().outputPath("row-rename.png"), clip: { x: 56, y: 0, width: 232, height: 300 } });

    // A refusal stays in the row, in words.
    refuse = true;
    await input.fill("col-busy");
    await input.press("Enter");
    await expect(list.getByRole("alert")).toHaveText("A session with this name already exists in the selected engine.");
    await expect(input).toBeVisible();
    refuse = false;
    await input.fill("col-renamed");
    await input.press("Enter");
    await expect(input).toBeHidden();
    expect(renames.at(-1)).toEqual({ backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c3", name: "col-renamed" });

    // F2 renames too; Escape leaves the name and the floating list alone.
    await list.locator("[data-pdmux-session='col-busy']").focus();
    await page.keyboard.press("F2");
    await expect(input).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(input).toBeHidden();
    await expect(list.locator("[data-pdmux-session='col-busy']")).toBeVisible();
    expect(renames).toHaveLength(2);

    await list.locator("[data-pdmux-session='col-shell']").hover();
    await menu.click();
    await page.getByTestId("session-menu-terminate").click();
    await expect(page.getByRole("dialog")).toContainText("col-shell");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
  });
});

/** The states the list draws, a gone host, a host that never came, and a long host to scroll. */
const STATES = mockHost("column-states", {
  sortOrder: 0,
  resource: LOAD,
  sessions: [
    { name: "st-waiting", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000d1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: now() - 300 } },
    { name: "st-working", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000d2", attached: 0, windows: 1, activity: { state: "busy", source: "hook", profile: "codex", since: now() - 720 } },
    { name: "st-done", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000d3", attached: 0, windows: 1, activity: { state: "idle", source: "hook", profile: "claude", since: now() - 300 } },
    { name: "st-shell", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000d4", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
  ],
});
const GONE = mockHost("column-gone", { sortOrder: 1, online: false, connected: false, lastSeenAt: new Date(Date.now() - 2 * 3_600_000 - 60_000).toISOString() });
const NEVER = mockHost("column-never", { sortOrder: 2, online: false, connected: false, lastSeenAt: null });
const LONG = mockHost("column-long", {
  sortOrder: 3,
  resource: LOAD,
  sessions: Array.from({ length: 36 }, (_, i) => ({
    name: `long-${String(i).padStart(2, "0")}`,
    backend: "native",
    sessionId: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
    attached: 0,
    windows: 1,
    activity: { state: "shell", source: "screen" },
  })),
});

test.describe("[TC-PDWEB-085] the list's states, gone hosts, selection and row menu", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    saved = await readLayout(request);
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), ...emptyGrid() } });
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [STATES, GONE, NEVER, LONG] satisfies MockHost[] }) : route.fallback()));
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("working, waiting and done read at the row's end; a gone host is muted and says since when", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    await expand(page, STATES.id as string);
    const list = page.locator("[data-pdmux-sidebar]");
    await expect(list.locator("[data-pdmux-session='st-working']")).toBeVisible();
    await list.screenshot({ path: test.info().outputPath("list-states.png") });
    const probe = await page.evaluate(({ gone, never, states }) => {
      const list = document.querySelector("[data-pdmux-sidebar]")!;
      const row = (name: string) => list.querySelector(`[data-pdmux-session='${name}']`)!;
      const host = (id: string) => list.querySelector(`[data-pdmux-host='${id}']`)!;
      const colour = (el: Element | null) => (el ? getComputedStyle(el).color : "");
      const probe = document.createElement("span");
      probe.className = "text-status-danger";
      list.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return {
        firstGroup: list.querySelector("[data-testid='session-list-body'] > section")?.getAttribute("data-testid"),
        tones: Object.fromEntries(["st-working", "st-done", "st-shell"].map((name) => [name, row(name).querySelector("[data-tone]")?.getAttribute("data-tone") ?? null])),
        markEnd: ["st-working", "st-done"].map((name) => Math.round(row(name).getBoundingClientRect().right - row(name).querySelector("[data-tone]")!.getBoundingClientRect().right)),
        goneRing: colour(host(gone).querySelector("[data-testid='reach-dot']")),
        goneName: colour(host(gone).querySelector("[data-pdmux-name]")),
        onlineName: colour(host(states).querySelector("[data-pdmux-name]")),
        danger,
        goneText: host(gone).querySelector("[data-pdmux-disconnected]")?.textContent?.trim(),
        // A never-connected host has no row of its own: it is counted in the fold at the end (TC-PDWEB-102).
        neverRow: list.querySelector(`[data-pdmux-host='${never}']`) !== null,
        fold: list.querySelector("[data-testid='session-list-never']")?.textContent?.trim(),
        listRight: Math.round(list.getBoundingClientRect().right),
        mainLeft: Math.round(document.querySelector("[data-pdmux-region='terminal']")!.getBoundingClientRect().left),
      };
    }, { gone: GONE.id as string, never: NEVER.id as string, states: STATES.id as string });
    expect(probe.firstGroup).toBe("session-list-attention");
    await expect(page.getByTestId("session-list-attention").locator("[data-pdmux-session='st-waiting']")).toBeVisible();
    expect(probe.tones).toEqual({ "st-working": "working", "st-done": "ready", "st-shell": null });
    for (const gap of probe.markEnd) expect(gap, "the state is not at the row's end").toBeLessThanOrEqual(12);
    // Measured before (2026-12-12): every offline ring was the danger colour.
    expect(probe.goneRing).not.toBe(probe.danger);
    expect(probe.goneRing).toBe(probe.goneName);
    expect(probe.onlineName).not.toBe(probe.goneName);
    expect(probe.goneText).toBe("disconnected 2h");
    expect(probe.neverRow).toBe(false);
    expect(probe.fold).toMatch(/hosts? never connected$/);
    // An open gone host is one row: no "no sessions" line under the head that says it is gone
    // (2026-12 review, d). Measured before: the line was there.
    await expand(page, GONE.id as string);
    await expect(list.locator(`[data-pdmux-sessions='${String(GONE.id)}'] [data-pdmux-empty='sessions']`)).toHaveCount(0);
    // One 1px line between the list and the content, no 6px gutter (measured before: 288 → 294).
    expect(probe.mainLeft - probe.listRight).toBe(0);
  });

  test("the focused pane's row scrolls into view; the row menu reaches the pane, the output and a window", async ({ page }) => {
    await ready(page, "/terminals");
    await openSidebar(page);
    await expand(page, STATES.id as string);
    await expand(page, LONG.id as string);
    const list = page.locator("[data-pdmux-sidebar]");
    const body = page.getByTestId("session-list-body");
    // Two sessions on the grid: one at the top of the list, one far down.
    await list.locator("[data-pdmux-session='long-35']").click();
    await list.locator("[data-pdmux-session='st-working']").click();
    await expect(list.locator("[data-pdmux-pane-number]")).toHaveCount(2);
    await body.evaluate((el) => (el.scrollTop = 0));
    const far = list.locator("[data-pdmux-session='long-35']");
    const inView = async (): Promise<boolean> =>
      far.evaluate((row) => {
        const box = row.getBoundingClientRect();
        const view = row.closest("[data-testid='session-list-body']")!.getBoundingClientRect();
        return box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5;
      });
    expect(await inView(), "the far row starts out of view").toBe(false);
    // Focus moves to its pane from the grid: the list follows.
    await page.locator("[data-pdmux-pane]").first().locator(".pdmux-pane-head").click({ position: { x: 4, y: 14 } });
    await expect(far).toHaveAttribute("data-pdmux-selected", "true");
    await expect.poll(inView, { message: "the selected row stays out of view" }).toBe(true);

    // The row menu, in its order; a session on the grid goes to its pane.
    const row = list.locator("[data-pdmux-session='st-working']").locator("xpath=..");
    await row.hover();
    await row.locator("[data-pdmux-session-menu]").click();
    const menu = page.getByTestId("session-menu");
    const items = await menu.locator("[role='menuitem'], [role='separator']").evaluateAll((nodes) =>
      nodes.map((node) => (node.getAttribute("role") === "separator" ? "|" : (node as HTMLElement).dataset.testid ?? "")),
    );
    expect(items).toEqual(["session-menu-rename", "session-menu-open", "session-menu-output", "session-menu-chat", "session-menu-window", "|", "session-menu-terminate"]);
    await expect(menu.getByTestId("session-menu-open")).toHaveText(/Go to pane 2/);
    await page.keyboard.press("Escape");
    const shell = list.locator("[data-pdmux-session='st-shell']").locator("xpath=..");
    await shell.hover();
    await shell.locator("[data-pdmux-session-menu]").click();
    await expect(menu.getByTestId("session-menu-open")).toHaveText(/Open in a pane/);
    await page.keyboard.press("Escape");
  });
});

test.describe("[TC-PDWEB-086] a host's name wins over its row's decorations", () => {
  test("a 14-character name with load and an update on offer is whole at the default width", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const saved = await readLayout(request);
    // 14 characters, the review site's host that was cut to 10.
    const NAMED = mockHost("review-pod-k14", { sortOrder: 0, resource: { ...LOAD, cpuPct: 80, memPct: 60 }, agentVersionState: "outdated", sessions: [] });
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [NAMED] satisfies MockHost[] }) : route.fallback()));
    await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
    try {
      await ready(page, "/terminals");
      await openSidebar(page);
      const row = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${NAMED.id}']`);
      await expect(row).toBeVisible();
      await row.screenshot({ path: test.info().outputPath("host-row.png") });
      const probe = await row.evaluate((el) => {
        const name = el.querySelector<HTMLElement>("[data-pdmux-name]")!;
        const load = el.querySelector<HTMLElement>("[data-pdmux-load]");
        return { text: name.textContent, cut: name.scrollWidth > name.clientWidth + 0.5, load: load ? Math.round(load.getBoundingClientRect().width) : null, update: el.querySelectorAll("[data-pdmux-update]").length };
      });
      expect(probe.text).toHaveLength(14);
      // Measured before (2026-12-12, 232px column): the name kept 10 letters beside an update mark.
      expect(probe.cut, "the host name is truncated").toBe(false);
      expect(probe.update).toBe(0);
      expect(probe.load).toBeLessThanOrEqual(28);
    } finally {
      await page.close();
      await writeLayout(request, saved);
    }
  });
});
