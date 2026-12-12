import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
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
    expect(probe.bars).toEqual([[28, 4], [28, 4], [28, 4], [28, 4]]);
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
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    // The dialog opens over the page it was asked from.
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
  });
});

test.describe("[TC-PDWEB-082] the host page holds the numbers behind the list's bars", () => {
  test("a host's page shows its four readings", async ({ page }) => {
    // A real host: the page reads the host from the API, which a mocked fleet does not reach.
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    const hosts = (await (await page.request.get("/api/hosts")).json()) as { id: string }[];
    test.skip(hosts.length === 0, "no host on this stack");
    await page.goto(`/hosts/${hosts[0]!.id}`);
    const readings = page.getByTestId("settings-dialog").getByTestId("host-usage-resources").locator(":scope > li");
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
    expect(await menu.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
    const before = await row.boundingBox();
    await row.hover();
    await expect.poll(() => menu.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
    // Inside the row, at its end.
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(before!.x + before!.width + 0.5);
    expect(menuBox.y).toBeGreaterThanOrEqual(before!.y - 0.5);
    await page.screenshot({ path: test.info().outputPath("row-hover.png"), clip: { x: 56, y: 0, width: 232, height: 300 } });

    await menu.click();
    await expect(page.getByTestId("session-menu").getByRole("menuitem")).toHaveText([/Rename session/, /Open in a new window/, /Terminate session/]);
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
