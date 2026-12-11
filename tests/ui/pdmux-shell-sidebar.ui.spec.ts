import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockHost, type MockHost } from "../helpers/fleet";
import { openSidebar } from "../helpers/shell";

/**
 * The shell's column is built from the app's shadcn Sidebar (2026-12-10 review).
 *
 * It used to stack host cards — a name, a second line, metric widgets, a cog, numbered pane
 * chips — at their own sizes beside a menu at another. Now every entry is one shadcn menu row:
 * one line, one type size, the same left edge. What a host needs (its sessions, its actions)
 * hangs off that row as a sub-list and a `⋯` menu rather than more lines inside it.
 */

const now = (): number => Math.floor(Date.now() / 1000);
const BUILD = mockHost("column-build", {
  sortOrder: 0,
  sessions: [
    { name: "col-waiting", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: now() - 600 } },
    { name: "col-busy", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c2", attached: 0, windows: 1, activity: { state: "busy", source: "hook", profile: "codex", since: now() - 120 } },
    { name: "col-shell", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000c3", attached: 0, windows: 1, activity: { state: "shell", source: "screen" } },
  ],
});
const DOWN = mockHost("column-down", { sortOrder: 1, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });

/** The mocked hosts are not this account's, so nothing the column does to them is saved. */
async function withFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [BUILD, DOWN] satisfies MockHost[] }) : route.fallback()));
  await page.route("**/api/prefs/layouts/**", (route) => (route.request().method() === "GET" ? route.fallback() : route.fulfill({ json: {} })));
}

async function expand(page: Page, hostId: string): Promise<void> {
  const row = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${hostId}']`);
  if ((await row.getAttribute("data-pdmux-collapsed")) === "true") await row.locator("[data-pdmux-fold]").click();
  await expect(row).toHaveAttribute("data-pdmux-collapsed", "false");
}

test.describe("[TC-PDWEB-065] the column is the app's shadcn Sidebar", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await withFleet(page);
  });

  test("every entry is one line at one type size, from one left edge", async ({ page }) => {
    await ready(page, "/");
    await openSidebar(page);
    await expand(page, BUILD.id as string);
    // Hovered on purpose: the managed active-state correction let a hovered row take the
    // active weight, so the name grew under the pointer.
    await page.locator(`[data-pdmux-host='${BUILD.id}'] [data-pdmux-fold]`).hover();

    const items = await page.locator("[data-pdmux-sidebar] [data-pdmux-item]").evaluateAll((nodes) =>
      nodes
        .filter((node) => node.getClientRects().length > 0)
        .map((node) => {
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          const text = node.querySelector("span.truncate, [data-pdmux-name]") ?? node;
          const textStyle = getComputedStyle(text);
          return {
            kind: (node as HTMLElement).dataset.pdmuxItem,
            current: node.getAttribute("aria-current") === "page",
            size: style.fontSize,
            weight: style.fontWeight,
            textSize: textStyle.fontSize,
            lines: Math.round(text.getBoundingClientRect().height / parseFloat(textStyle.lineHeight)),
            left: Math.round(box.left),
            height: Math.round(box.height),
          };
        }),
    );
    expect(new Set(items.map((item) => item.kind))).toEqual(new Set(["nav", "host", "session"]));
    expect(new Set(items.flatMap((item) => [item.size, item.textSize])), "an entry is set in its own type size").toEqual(new Set(["14px"]));
    expect(items.filter((item) => item.weight !== (item.current ? "500" : "400")), "only the current entry is medium").toEqual([]);
    expect(items.filter((item) => item.lines !== 1), "an entry wraps to a second line").toEqual([]);
    // The menu's first column and the hosts share an edge; sessions are indented under the host
    // they belong to. The menu is two columns since 2026-12-10 (TC-PDWEB-069), so its second
    // column has an edge of its own.
    const hostLefts = new Set(items.filter((item) => item.kind === "host").map((item) => item.left));
    const navLefts = [...new Set(items.filter((item) => item.kind === "nav").map((item) => item.left))].sort((a, b) => a - b);
    expect(hostLefts.size).toBe(1);
    expect(navLefts[0], "the menu does not start at the hosts' edge").toBe([...hostLefts][0]);
    expect(navLefts.length, "the menu is drawn in more than two columns").toBeLessThanOrEqual(2);
    expect(items.filter((item) => item.kind !== "session" && item.height !== 32), "a row is not shadcn's 32px").toEqual([]);
    // No second line and no metrics: nothing the cards used to carry is left in a row.
    await expect(page.locator("[data-pdmux-sidebar] :is(.pdmux-card, [data-pdmux-widget], .pdmux-cog)")).toHaveCount(0);
  });

  test("the hosts label carries the count and the add action, and no row follows the last host", async ({ page }) => {
    await ready(page, "/");
    await openSidebar(page);
    const label = page.getByTestId("shell-hosts-label");
    await expect(label).toContainText("2");
    const add = page.locator("[data-pdmux-sidebar] [data-pdmux-add-host]");
    await expect(add).toHaveCount(1);
    const [labelBox, addBox] = [(await label.boundingBox())!, (await add.boundingBox())!];
    expect(addBox.y + addBox.height / 2).toBeGreaterThan(labelBox.y);
    expect(addBox.y + addBox.height / 2).toBeLessThan(labelBox.y + labelBox.height);
    const last = await page.locator("[data-pdmux-sidebar] [data-sidebar='group-content'] > ul > *").last().getAttribute("data-pdmux-host");
    expect(last, "something follows the last host row").toBe(DOWN.id);
  });

  test("a row says its state by shape and what waits; its sessions open on the grid", async ({ page }) => {
    await ready(page, "/");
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
    const sessions = build.locator("[data-pdmux-item='session']");
    await expect(sessions).toHaveCount(3);
    expect(await sessions.evaluateAll((nodes) => nodes.map((node) => node.tagName))).toEqual(["BUTTON", "BUTTON", "BUTTON"]);
    await expect(sessions.filter({ hasText: "col-waiting" }).locator("[data-tone]")).toHaveAttribute("data-tone", "attention");
    // Each session's own name, whatever order the column sorts them in.
    expect(await sessions.evaluateAll((nodes) => nodes.map((node) => [node.querySelector("span.truncate")?.textContent?.trim(), node.querySelector("span.truncate")?.getAttribute("title")])))
      .toEqual(expect.arrayContaining([["col-waiting", "col-waiting"], ["col-busy", "col-busy"], ["col-shell", "col-shell"]]));

    await sessions.filter({ hasText: "col-waiting" }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
    await expect(page.locator("[data-pdmux-pane]:not([hidden])").filter({ hasText: "col-waiting" })).toHaveCount(1);
  });

  test("the ⋯ menu moves a host and leads to its settings", async ({ page }) => {
    await ready(page, "/");
    await openSidebar(page);
    const order = (): Promise<(string | null)[]> =>
      page.locator("[data-pdmux-sidebar] [data-pdmux-host]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-pdmux-host")));
    expect(await order()).toEqual([BUILD.id, DOWN.id]);

    const build = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${BUILD.id}']`);
    await build.hover();
    await build.locator("[data-pdmux-host-menu]").click();
    await expect(page.getByTestId("host-menu-up")).toHaveAttribute("data-disabled", "");
    await page.getByTestId("host-menu-down").click();
    await expect.poll(order).toEqual([DOWN.id, BUILD.id]);

    await build.hover();
    await build.locator("[data-pdmux-host-menu]").click();
    await page.getByTestId("host-menu-settings").click();
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname === "/");
  });
});
