import { type Page, expect } from "@playwright/test";
import { clickUntil } from "./pdmux-hydration";

type SidebarState = "open" | "hidden";

/** The sidebar state the SERVER has in the default layout, or `unknown` while it cannot answer. */
async function savedSidebar(page: Page): Promise<SidebarState | "unknown"> {
  const response = await page.request.get("/api/prefs");
  if (!response.ok()) return "unknown";
  const prefs = (await response.json()) as {
    layouts?: { payload?: { sidebarOpen?: unknown }; isDefault?: boolean }[];
  };
  const layout = prefs.layouts?.find((entry) => entry.isDefault) ?? prefs.layouts?.[0];
  return layout?.payload?.sidebarOpen === false ? "hidden" : "open";
}

/**
 * Toggle the dashboard's sidebar until the shell shows `state`, then wait for the
 * server to have it too.
 */
async function setSidebar(page: Page, state: SidebarState): Promise<void> {
  const shell = page.locator("[data-testid='dashboard-shell']");
  await expect(async () => {
    if ((await shell.getAttribute("data-sidebar")) !== state) {
      await page.locator("[data-testid='toggle-sidebar']").click();
    }
    await expect(shell).toHaveAttribute("data-sidebar", state, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });

  // …and wait for the SERVER to know. Layout writes are debounced, so a full document
  // load right after the click reads the old row — measured: the dashboard said `open`,
  // then a document load of it rendered `hidden`.
  await expect
    .poll(() => savedSidebar(page), { timeout: 10_000, message: "the layout write never reached the server" })
    .toBe(state);
}

/**
 * Make sure the shell's sidebar is showing.
 *
 * It is chrome, not page content — the fleet cards and the way to host management live
 * in it — and its collapsed state is PERSISTED per user. So a spec that reaches for
 * anything inside it cannot assume the previous spec (or the previous person at this
 * browser) left the column open; when it is collapsed the contents are legitimately
 * invisible and every click on them times out. The toggle is on the dashboard only.
 */
export async function openSidebar(page: Page): Promise<void> {
  // Only the terminal page has the list and its button (2026-12 redesign, B); every other place
  // has no column at desktop widths, and the rail that navigates is always on screen.
  if ((await page.locator("[data-testid='toggle-sidebar']").count()) === 0) return;
  await setSidebar(page, "open");
}

/** Collapse the dashboard's sidebar and wait until the server has the collapsed layout. */
export async function collapseSidebar(page: Page): Promise<void> {
  await setSidebar(page, "hidden");
}

/** The account menu: the rail's avatar at desktop widths, the column's footer row on a phone. */
export async function openUserMenu(page: Page): Promise<void> {
  const menu = page.locator("[data-testid='shell-user-menu']");
  if (await menu.isVisible()) return;
  await clickUntil(page, "[data-testid='shell-user']", menu);
}


/**
 * Opens the shared modal: the rail's gear at desktop widths. A phone has no rail and no column
 * (2026-12 redesign), so there it is the account menu at the top right of home.
 */
export async function openSettings(page: Page, tab: string): Promise<void> {
  if (!await page.getByTestId("settings-dialog").isVisible()) {
    const gear = page.getByTestId("shell-rail-settings");
    if (await gear.isVisible()) {
      await gear.click();
    } else {
      if (new URL(page.url()).pathname !== "/") await page.getByTestId("shell-tab-home").click();
      await clickUntil(page, "[data-testid='phone-home-head'] [data-testid='shell-user']", page.getByTestId("shell-user-menu"));
      await page.getByTestId("shell-user-settings").click();
    }
  }
  // On a phone the window shows one tab at a time; go back to its tab list first.
  const back = page.getByTestId("settings-back");
  if (await back.isVisible()) await back.click();
  await page.getByTestId(`settings-tab-${tab}`).click();
  await page.getByTestId(`settings-content-${tab}`).waitFor();
}

/**
 * A phone's region (2026-12 redesign): the bottom tabs hold the places (home, terminals,
 * workflows, and hosts, which is the `/hosts` page), and Git and Files are toggles in the terminal's header. A toggle pressed
 * again returns to the terminal, so this taps it only when the region is not already shown.
 */
export async function showPhoneView(page: Page, view: "terminal" | "git" | "files"): Promise<void> {
  const shell = page.locator("[data-testid='dashboard-shell']");
  if (view === "terminal") {
    await page.locator("[data-testid='shell-tab-terminal']").click();
  } else if ((await shell.getAttribute("data-view")) !== view) {
    await page.locator(`[data-testid='phone-toggle-${view}']`).click();
  }
  await expect(shell).toHaveAttribute("data-view", view);
}
