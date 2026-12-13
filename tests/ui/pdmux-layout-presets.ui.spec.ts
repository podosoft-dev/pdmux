import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { writeLayout } from "../helpers/pdmux-layout";

/**
 * Saved layouts: one menu in the terminal tool row switches between whole arrangements, saves the
 * screen as a new one, renames, makes one the default and deletes. Which one a screen shows is
 * that device's choice; the others keep theirs.
 */

interface Row { name: string; isDefault: boolean; payload: Record<string, unknown> }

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
  await request.patch("/api/prefs/layouts/default", { data: { isDefault: true } });
  for (const row of await rows(request)) if (row.name !== "default") await request.delete(`/api/prefs/layouts/${row.name}`);
  for (const row of before) await writeLayout(request, row);
});

async function screen(browser: Browser, state: string): Promise<Page> {
  // A fresh context per screen: the choice of layout is per device (a cookie), so each starts
  // with none and opens the default.
  const context = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 900 } });
  contexts.push(context);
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

test("[TC-NEW-C7] save, switch, rename, make default and delete a saved layout", async ({ browser, request, e2eState }) => {
  const a = await screen(browser, e2eState);
  expect(await cellWidths(a)).toHaveLength(4);
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");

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

  // A second device has made no choice: it opens the default, and stays there when A switches.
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

  // Make it the default: the default can no longer be deleted, the old one can.
  await menu(a);
  await a.getByTestId("layout-menu-default").click();
  await expect.poll(async () => (await rows(request)).find((row) => row.isDefault)?.payload.label).toBe("Pair");
  await menu(a);
  await expect(a.getByTestId("layout-menu-delete")).toHaveAttribute("data-disabled", "");
  await expect(a.getByTestId("layout-menu-default-note")).toBeVisible();
  await a.keyboard.press("Escape");
  // B, still open on the old default, is not moved: a default is what a screen opens with.
  await b.waitForTimeout(1_500);
  await expect(b.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");

  // Give the default back and delete Pair with a confirm. A moves to the default.
  await request.patch("/api/prefs/layouts/default", { data: { isDefault: true } });
  await a.reload();
  await ready(a, "/terminals");
  await menu(a);
  await a.getByTestId("layout-menu-delete").click();
  await expect(a.getByTestId("layout-delete-confirm")).toBeVisible();
  await a.getByTestId("layout-delete-confirm").getByRole("button", { name: "Delete" }).click();
  await expect(a.getByTestId("layout-menu")).toHaveAccessibleName("Layout: Default");
  await expect.poll(() => cellWidths(a)).toHaveLength(4);
  expect((await rows(request)).map((row) => row.name)).toEqual(["default"]);
});

test("[TC-NEW-C8] a layout chosen on one device stays its own, and a deleted one falls back", async ({ browser, request, e2eState }) => {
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
});

test("[TC-NEW-C9] at most 12 layouts, said where a person meets the limit", async ({ browser, request, e2eState }) => {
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

test("[TC-NEW-C10] a 64-character layout name keeps the tool row one 40px line", async ({ browser, request, e2eState }) => {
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
