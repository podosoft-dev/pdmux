import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { writeLayout } from "../helpers/pdmux-layout";

/**
 * A phone switches saved layouts and does nothing else with them: the session sheet lists them
 * with a check on the one on screen, under one line saying what a layout means on a phone (it
 * shows one terminal at a time, so a layout sets which terminals it moves between and in what
 * order). Making, renaming and deleting stay in the desktop tool row.
 * Engine: this project's Chromium with the iPhone's UA, touch and coarse pointer.
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone });

interface Row { name: string; isDefault: boolean; payload: Record<string, unknown> }
const LONG = "A very long layout name that fills all sixty-four characters, ok";

let before: Row[] = [];
async function rows(request: APIRequestContext): Promise<Row[]> {
  return ((await (await request.get("/api/prefs")).json()) as { layouts: Row[] }).layouts;
}

test.beforeEach(async ({ request }) => {
  before = await rows(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  const hostId = hosts[0]?.id ?? "";
  test.skip(!hostId, "no host to place panes on");
  const slot = (id: string): Record<string, unknown> => ({ id, hostId, kind: "shell", session: null });
  for (const row of before) if (row.name !== "default") await request.delete(`/api/prefs/layouts/${row.name}`);
  await request.put("/api/prefs/layouts/default", { data: { isDefault: true, payload: { mode: "split4", page: 0, slots: [slot("p1"), slot("p2"), slot("p3")] } } });
  const created = await request.post("/api/prefs/layouts", { data: { label: LONG, payload: { mode: "split2", page: 0, slots: [slot("q2"), slot("q1")] } } });
  expect(created.ok(), await created.text()).toBe(true);
});

test.afterEach(async ({ request }) => {
  for (const row of await rows(request)) if (row.name !== "default") await request.delete(`/api/prefs/layouts/${row.name}`);
  for (const row of before) {
    if (row.name === "default") await writeLayout(request, row);
    else await request.post("/api/prefs/layouts", { data: { label: String(row.payload.label ?? row.name), payload: row.payload } });
  }
});

/**
 * The panes in the grid, in order, by their slot id. A phone mounts only the one it shows, which
 * is the layout's first: so the order is seen in which pane comes first (`q2` was listed before
 * `q1` on purpose).
 */
async function panes(page: Page): Promise<string[]> {
  return page.locator("[data-pdmux-grid] [data-pdmux-pane]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.pdmuxPane ?? ""));
}

test("[TC-PDWEB-133] a phone switches layouts from the session sheet, and only switches", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await ready(page, "/terminals");
  await expect.poll(() => panes(page)).toEqual(["p1"]);

  await page.getByTestId("phone-session-button").click();
  const sheet = page.getByTestId("phone-session-sheet");
  await expect(sheet).toBeVisible();
  const section = sheet.getByTestId("phone-layout-section");
  await section.scrollIntoViewIfNeeded();
  // What a layout is on a phone is behind the circled i of the heading.
  const help = section.getByRole("button", { name: "Help: Layouts", exact: true });
  await help.tap();
  await expect(page.getByTestId("info-hint-content")).toHaveText("On a phone, a layout sets which terminals you move between and in what order.");
  await help.tap();
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
  const items = sheet.getByTestId("phone-layout-item");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute("aria-current", "true");
  // Switching only: nothing here makes, renames or deletes a layout.
  for (const id of ["layout-menu-save-as", "layout-menu-rename", "layout-menu-delete", "layout-menu"]) await expect(sheet.getByTestId(id)).toHaveCount(0);
  await expect(section.getByRole("button")).toHaveCount(3);

  // Fingertip rows, and nothing past the sheet's edge at 320 (a long name truncates in its row).
  const geometry = await section.evaluate((node) => {
    const sheetBox = node.closest("[data-testid='phone-session-sheet']")!.getBoundingClientRect();
    const parts = [...node.querySelectorAll<HTMLElement>("h3, [data-testid='info-hint'], [data-testid='phone-layout-item']")];
    return {
      heights: [...node.querySelectorAll<HTMLElement>("[data-testid='phone-layout-item']")].map((item) => item.getBoundingClientRect().height),
      outside: parts.filter((part) => {
        const box = part.getBoundingClientRect();
        return box.left < sheetBox.left - 0.5 || box.right > sheetBox.right + 0.5 || box.width === 0;
      }).length,
      help: node.querySelector<HTMLElement>("[data-testid='info-hint']")!.getBoundingClientRect().height,
      sheetRight: sheetBox.right,
    };
  });
  test.info().annotations.push({ type: "measured 320x568, Chromium iPhone 13 emulation", description: JSON.stringify(geometry) });
  expect(Math.min(...geometry.heights), "a layout row under 44px").toBeGreaterThanOrEqual(44);
  expect(geometry.outside).toBe(0);
  expect(geometry.help, "the circled i under 44px").toBeGreaterThanOrEqual(44);
  expect(geometry.sheetRight).toBeLessThanOrEqual(320);

  // Switch: the panes and their order change, and the sheet closes.
  await items.nth(1).click();
  await expect(sheet).toBeHidden();
  await expect.poll(() => panes(page)).toEqual(["q2"]);
  await page.getByTestId("phone-session-button").click();
  await expect(sheet.getByTestId("phone-layout-item").nth(1)).toHaveAttribute("aria-current", "true");
  await sheet.getByTestId("phone-layout-item").nth(0).click();
  await expect.poll(() => panes(page)).toEqual(["p1"]);
});
