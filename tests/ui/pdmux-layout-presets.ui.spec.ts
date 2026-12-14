import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { writeLayout } from "../helpers/pdmux-layout";

/**
 * Saved layouts: one menu in the terminal tool row switches between whole arrangements, saves the
 * screen as a new one, renames and deletes. Which one a screen shows is that device's choice; a
 * device that chose nothing opens the built-in layout, which cannot be renamed or deleted.
 */

interface Row { name: string; isDefault: boolean; payload: Record<string, unknown> }

const GONE = "The layout on this screen was deleted on another screen. Showing the Default layout.";
let before: Row[] = [];
let hostId = "";
const contexts: BrowserContext[] = [];

async function rows(request: APIRequestContext): Promise<Row[]> {
  return ((await (await request.get("/api/prefs")).json()) as { layouts: Row[] }).layouts;
}

test.beforeEach(async ({ request }) => {
  before = await rows(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  hostId = hosts[0]?.id ?? "";
  test.skip(!hostId, "the e2e organization has no host to place panes on");
  // Start from the default alone, as a four-pane grid with three panes.
  const slot = (id: string): Record<string, unknown> => ({ id, hostId, kind: "shell", session: null });
  await request.put("/api/prefs/layouts/default", { data: { isDefault: true, payload: { mode: "split4", page: 0, slots: [slot("p1"), slot("p2"), slot("p3")], sidebarOpen: true } } });
  for (const row of await rows(request)) if (row.name !== "default") await request.delete(`/api/prefs/layouts/${row.name}`);
});

test.afterEach(async ({ request }) => {
  for (const context of contexts.splice(0)) await context.close();
  for (const row of await rows(request)) if (row.name !== "default") await request.delete(`/api/prefs/layouts/${row.name}`);
  // The built-in row is written back; a saved one can only be made again (under a new row name).
  for (const row of before) {
    if (row.name === "default") await writeLayout(request, row);
    else await request.post("/api/prefs/layouts", { data: { label: String(row.payload.label ?? row.name), payload: row.payload } });
  }
});

async function screen(browser: Browser, state: string, deaf = false): Promise<Page> {
  // A fresh context per screen: the choice of layout is per device (a cookie), so each starts
  // with none and opens the default.
  const context = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 900 } });
  contexts.push(context);
  // A deaf screen hears no change notices, as a page whose event stream dropped would not.
  if (deaf) await context.route("**/api/fleet/events**", (route) => route.abort());
  const page = await context.newPage();
  await ready(page, "/terminals");
  return page;
}

/** The cells on screen, as `width x height`. */
async function cellWidths(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-pdmux-grid] [data-pdmux-cell]")]
      .filter((cell) => !cell.hidden)
      .map((cell) => {
        const box = cell.getBoundingClientRect();
        return `${Math.round(box.width)}x${Math.round(box.height)}`;
      }),
  );
}
const area = (cell: string | undefined): number => (cell ?? "0x0").split("x").map(Number).reduce((a, b) => a * b, 1);

async function menu(page: Page): Promise<void> {
  await page.getByTestId("layout-menu").click();
  await expect(page.getByTestId("layout-menu-content")).toBeVisible();
}

async function nameIt(page: Page, item: string, name: string): Promise<void> {
  await menu(page);
  await page.getByTestId(item).click();
  // The menu is gone before the panel opens: never a popup on a popup.
  await expect(page.getByTestId("layout-menu-content")).toHaveCount(0);
  await expect(page.getByTestId("layout-name-panel")).toBeVisible();
  await page.getByTestId("layout-name-input").fill(name);
  await page.getByTestId("layout-name-save").click();
  await expect(page.getByTestId("layout-name-panel")).toHaveCount(0);
}

test("[TC-PDWEB-126] save, switch, rename and delete a saved layout; the built-in one offers neither", async ({ browser, request, e2eState }) => {
  const a = await screen(browser, e2eState);
  expect(await cellWidths(a)).toHaveLength(4);
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");

  // The built-in layout on screen: no Rename, no Delete, and one line saying why. No "default"
  // to move either: what a device opens is its own choice.
  await menu(a);
  await expect(a.getByTestId("layout-menu-rename")).toHaveCount(0);
  await expect(a.getByTestId("layout-menu-delete")).toHaveCount(0);
  await expect(a.getByTestId("layout-menu-default")).toHaveCount(0);
  await expect(a.getByTestId("layout-menu-built-in-note")).toHaveText("The Default layout is built in. It cannot be renamed or deleted.");
  await a.keyboard.press("Escape");

  // Save the screen as a new layout; it is now the one on screen, and edits save into it.
  await nameIt(a, "layout-menu-save-as", "Two up");
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Two up");
  await a.getByTestId("mode-split2").click();
  await expect.poll(() => cellWidths(a)).toHaveLength(2);
  const two = await cellWidths(a);
  await expect.poll(async () => (await rows(request)).find((row) => row.payload.label === "Two up")?.payload.mode).toBe("split2");
  expect((await rows(request)).find((row) => row.name === "default")?.payload.mode).toBe("split4");

  // Switching changes the grid itself: four quarter cells, then two half cells again.
  await menu(a);
  await a.getByTestId("layout-menu-item").filter({ hasText: "Default" }).click();
  await expect.poll(() => cellWidths(a)).toHaveLength(4);
  const four = await cellWidths(a);
  // A quarter of the grid, where the two-pane split gave each pane a half.
  expect(area(four[0])).toBeLessThan(area(two[0]) * 0.6);
  await menu(a);
  await a.getByTestId("layout-menu-item").filter({ hasText: "Two up" }).click();
  await expect.poll(() => cellWidths(a)).toEqual(two);

  // A saved layout on screen offers Rename and Delete, and no note.
  await menu(a);
  await expect(a.getByTestId("layout-menu-rename")).toBeVisible();
  await expect(a.getByTestId("layout-menu-delete")).toBeVisible();
  await expect(a.getByTestId("layout-menu-built-in-note")).toHaveCount(0);
  await a.keyboard.press("Escape");

  // A second device has made no choice: it opens the built-in layout, and stays there when A switches.
  const b = await screen(browser, e2eState);
  await expect(b.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");
  expect(await cellWidths(b)).toHaveLength(4);

  // Rename.
  await nameIt(a, "layout-menu-rename", "Pair");
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Pair");
  // A taken name is refused in words, ignoring case.
  await menu(a);
  await a.getByTestId("layout-menu-save-as").click();
  await a.getByTestId("layout-name-input").fill("pair");
  await a.getByTestId("layout-name-save").click();
  await expect(a.getByTestId("layout-name-error")).toHaveText("Another layout already has this name.");
  await a.keyboard.press("Escape");

  // The routes keep the default on the built-in row: PATCH only renames, and the built-in one
  // can be neither renamed nor deleted.
  const pair = (await rows(request)).find((row) => row.payload.label === "Pair")!;
  const promote = await request.patch(`/api/prefs/layouts/${pair.name}`, { data: { isDefault: true } });
  expect(promote.status()).toBe(400);
  expect((await request.patch("/api/prefs/layouts/default", { data: { label: "Mine" } })).status()).toBe(409);
  expect((await request.delete("/api/prefs/layouts/default")).status()).toBe(409);
  expect((await rows(request)).filter((row) => row.isDefault).map((row) => row.name)).toEqual(["default"]);

  // Delete Pair with a confirm. A moves to the built-in layout.
  await menu(a);
  await a.getByTestId("layout-menu-delete").click();
  await expect(a.getByTestId("layout-delete-confirm")).toBeVisible();
  await a.getByTestId("layout-delete-confirm").getByRole("button", { name: "Delete" }).click();
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");
  await expect.poll(() => cellWidths(a)).toHaveLength(4);
  expect((await rows(request)).map((row) => row.name)).toEqual(["default"]);
});

test("[TC-PDWEB-127] a layout chosen on one device stays its own, and a deleted one falls back", async ({ browser, request, e2eState }) => {
  const created = (await (await request.post("/api/prefs/layouts", { data: { label: "Solo", payload: { mode: "tab", slots: [{ id: "p1", hostId, kind: "shell", session: null }] } } })).json()) as Row;
  const a = await screen(browser, e2eState);
  const b = await screen(browser, e2eState);
  await menu(a);
  await a.getByTestId("layout-menu-item").filter({ hasText: "Solo" }).click();
  await expect.poll(() => cellWidths(a)).toHaveLength(1);
  // Reloaded, A opens what it chose; B never chose and still shows the default.
  await a.reload();
  await ready(a, "/terminals");
  expect(await cellWidths(a)).toHaveLength(1);
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Solo");
  await expect(b.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");
  expect(await cellWidths(b)).toHaveLength(4);
  // Deleted elsewhere (B's device, through the API): A moves to the default without a reload.
  await b.request.delete(`/api/prefs/layouts/${created.name}`);
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default", { timeout: 3_000 });
  await expect.poll(() => cellWidths(a)).toHaveLength(4);
  await expect(a.locator("[data-sonner-toast]").filter({ hasText: GONE })).toHaveCount(1);
});

test("[TC-PDWEB-131] a save that lands after the layout was deleted does not bring it back", async ({ browser, request, e2eState }) => {
  const created = (await (await request.post("/api/prefs/layouts", { data: { label: "Late", payload: { mode: "split4", slots: [{ id: "p1", hostId, kind: "shell", session: null }] } } })).json()) as Row;
  const a = await screen(browser, e2eState, true);
  await menu(a);
  await a.getByTestId("layout-menu-item").filter({ hasText: "Late" }).click();
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Late");
  // A hears no notices, so its next save is the first it learns of the deletion.
  expect((await request.delete(`/api/prefs/layouts/${created.name}`)).ok()).toBe(true);
  // The route refuses to create it again; only the built-in row is made by a save.
  expect((await request.put(`/api/prefs/layouts/${created.name}`, { data: { payload: { mode: "split2" } } })).status()).toBe(404);
  const put = a.waitForResponse((response) => response.url().endsWith(`/api/prefs/layouts/${created.name}`) && response.request().method() === "PUT");
  await a.getByTestId("mode-split2").click();
  expect((await put).status()).toBe(404);
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");
  await expect.poll(() => cellWidths(a)).toHaveLength(4);
  await expect(a.locator("[data-sonner-toast]").filter({ hasText: GONE })).toHaveCount(1);
  await a.waitForTimeout(1_500);
  await expect(a.locator("[data-sonner-toast]").filter({ hasText: GONE })).toHaveCount(1);
  expect((await rows(request)).map((row) => row.name)).toEqual(["default"]);
});

test("[TC-PDWEB-128] at most 12 layouts, said where a person meets the limit", async ({ browser, request, e2eState }) => {
  for (let index = 1; index < 12; index += 1) {
    const created = await request.post("/api/prefs/layouts", { data: { label: `Layout ${index}`, payload: { mode: "split4" } } });
    expect(created.ok(), await created.text()).toBe(true);
  }
  const refused = await request.post("/api/prefs/layouts", { data: { label: "Thirteenth", payload: {} } });
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("LAYOUT_LIMIT_REACHED");
  const a = await screen(browser, e2eState);
  await menu(a);
  await expect(a.getByTestId("layout-menu-item")).toHaveCount(12);
  await expect(a.getByTestId("layout-menu-save-as")).toHaveAttribute("data-disabled", "");
  await expect(a.getByTestId("layout-menu-limit")).toHaveText("You can keep up to 12 layouts. Delete one to save a new one.");
});

test("[TC-PDWEB-129] a 64-character layout name keeps the tool row one 40px line", async ({ browser, request, e2eState }) => {
  const label = "A very long layout name that fills all sixty-four characters, ok";
  expect(label).toHaveLength(64);
  const created = (await (await request.post("/api/prefs/layouts", { data: { label, payload: { mode: "split4" } } })).json()) as Row;
  for (const width of [1440, 1000]) {
    const a = await screen(browser, e2eState);
    await a.setViewportSize({ width, height: 900 });
    await menu(a);
    await a.getByTestId("layout-menu-item").filter({ hasText: label }).click();
    await expect(a.getByTestId("layout-menu")).toHaveAccessibleName(`Layout: ${label}`);
    const box = await a.evaluate(() => {
      const rect = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
      const row = rect("[data-testid='terminal-toolbar']");
      const menuButton = rect("[data-testid='layout-menu']");
      const files = rect("[data-testid='toggle-files']");
      const add = rect("[data-testid='add-terminal']");
      return { rowHeight: row.height, rowRight: row.right, menuLeft: menuButton.left, menuRight: menuButton.right, menuWidth: menuButton.width, addRight: add.right, filesLeft: files.left, filesRight: files.right };
    });
    test.info().annotations.push({ type: `measured ${width}`, description: JSON.stringify(box) });
    expect(box.rowHeight).toBe(40);
    expect(box.menuWidth).toBeLessThanOrEqual(192);
    expect(box.menuLeft).toBeGreaterThanOrEqual(box.addRight);
    expect(box.menuRight).toBeLessThanOrEqual(box.filesLeft);
    expect(box.filesRight).toBeLessThanOrEqual(box.rowRight);
  }
  await request.delete(`/api/prefs/layouts/${created.name}`);
});

test("[TC-PDWEB-132] under 46rem the layout button is an icon square that still names the layout", async ({ browser, request, e2eState }) => {
  const label = "A very long layout name that fills all sixty-four characters, ok";
  await request.post("/api/prefs/layouts", { data: { label, payload: { mode: "split4" } } });
  const a = await screen(browser, e2eState);
  await menu(a);
  await a.getByTestId("layout-menu-item").filter({ hasText: label }).click();
  // 1280 wide with the host list and the files dock open: the tool row is under 46rem. (Under
  // 1200 the list lies over the grid instead, and the row keeps its width.)
  await a.setViewportSize({ width: 1280, height: 900 });
  for (const id of ["toggle-sidebar", "toggle-files"]) {
    const toggle = a.getByTestId(id);
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }
  await expect(a.getByTestId("layout-menu-name")).toBeHidden();
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName(`Layout: ${label}`);
  const box = await a.evaluate(() => {
    const rect = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
    const row = rect("[data-testid='terminal-toolbar']");
    const menuButton = rect("[data-testid='layout-menu']");
    const buttons = [...document.querySelectorAll<HTMLElement>("[data-testid='terminal-toolbar'] button")]
      .filter((node) => node.offsetParent !== null)
      .map((node) => node.getBoundingClientRect());
    return {
      rowWidth: row.width,
      rowHeight: row.height,
      menuWidth: menuButton.width,
      menuHeight: menuButton.height,
      outside: buttons.filter((button) => button.left < row.left - 0.5 || button.right > row.right + 0.5 || button.width === 0).length,
      scrolls: document.querySelector<HTMLElement>("[data-testid='terminal-toolbar']")!.scrollWidth > Math.ceil(row.width),
    };
  });
  test.info().annotations.push({ type: "measured 1280, list and files open, headless Chromium dpr 1", description: JSON.stringify(box) });
  // The toolbar's container query is on the row itself: under 46rem (736px) the name is dropped.
  expect(box.rowWidth).toBeLessThan(736);
  expect(box.rowHeight).toBe(40);
  expect(box.menuWidth).toBeGreaterThanOrEqual(32);
  expect(box.menuWidth).toBe(box.menuHeight);
  expect(box.outside).toBe(0);
  expect(box.scrolls).toBe(false);
});
