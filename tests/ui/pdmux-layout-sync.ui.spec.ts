import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";

/**
 * One account, two screens: what one screen arranges shows on the other without a reload, and
 * what only describes one screen (focus, its host list, its docks) stays on that screen.
 *
 * Measured before (2026-12-13, two contexts of one account): screen A chose a two-pane split and
 * the server had it, screen B kept drawing four panes, and when B then opened its git dock it
 * saved its stale four-pane grid over A's. The desktop app has the same defect behind its sync.
 *
 * Web to web here; the desktop leg is the sync's unit specs (`desktop.service.spec.ts`,
 * `desktop-client.spec.ts`) plus the same notice on the desktop's own API.
 */

let saved: SavedLayout | null = null;
let hostId = "";
const contexts: BrowserContext[] = [];

test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  hostId = hosts[0]?.id ?? "";
  test.skip(!hostId, "the e2e organization has no host to place panes on");
});
test.afterEach(async ({ request }) => {
  for (const context of contexts.splice(0)) await context.close();
  await writeLayout(request, saved);
});

async function screen(browser: Browser, state: string): Promise<Page> {
  const context = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  await ready(page, "/terminals");
  return page;
}

/** The grid's cells on screen: which pane is in each and where. */
async function grid(page: Page): Promise<Array<{ pane: string | null; x: number; y: number; width: number; height: number }>> {
  return page.evaluate(() =>
    // A pane of another page stays mounted (its terminal keeps running) but hidden.
    [...document.querySelectorAll<HTMLElement>("[data-pdmux-grid] [data-pdmux-cell]")].filter((cell) => !cell.hidden).map((cell) => {
      const box = cell.getBoundingClientRect();
      return { pane: cell.dataset.pdmuxPane ?? null, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
    }),
  );
}

async function seed(request: APIRequestContext): Promise<void> {
  const slot = (id: string): Record<string, unknown> => ({ id, hostId, kind: "shell", session: null });
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { mode: "split4", page: 0, slots: [slot("p1"), slot("p2"), slot("p3")], focusId: null, zoomId: null, sidebarOpen: true, dockOpen: false, filesOpen: false },
  });
}

test("[TC-PDWEB-125] a split made on one screen shows on the other, and each keeps its own view", async ({ browser, request, e2eState }) => {
  await seed(request);
  const a = await screen(browser, e2eState);
  const b = await screen(browser, e2eState);
  await expect(a.locator("[data-pdmux-grid] [data-pdmux-cell]")).toHaveCount(4);
  await expect(b.locator("[data-pdmux-grid] [data-pdmux-cell]")).toHaveCount(4);

  // B's own view: its host list folded and its focus on the second pane. Neither may reach A.
  await b.getByTestId("toggle-sidebar").click();
  await expect(b.getByTestId("toggle-sidebar")).toHaveAttribute("aria-pressed", "false");
  await b.locator('[data-pdmux-pane="p2"]').click();
  await expect(b.locator('[data-pdmux-pane="p2"][data-pdmux-focused="true"]')).toHaveCount(1);
  await a.waitForTimeout(2_000);
  await expect(a.getByTestId("toggle-sidebar")).toHaveAttribute("aria-pressed", "true");
  await expect(a.locator('[data-pdmux-pane="p2"][data-pdmux-focused="true"]')).toHaveCount(0);

  // A re-reads nothing for its own change, and its panes are not drawn again.
  const rereads: string[] = [];
  a.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/prefs") rereads.push(request.url());
  });
  await a.locator('[data-pdmux-pane="p1"]').evaluate((element) => ((element as HTMLElement & { marked?: boolean }).marked = true));

  // A splits the grid in two.
  await a.getByTestId("mode-split2").click();
  const started = Date.now();
  await expect.poll(async () => (await grid(b)).length, { timeout: 2_000 }).toBe(2);
  const elapsed = Date.now() - started;
  const cellsB = await grid(b);
  const cellsA = await grid(a);
  // Geometry, not only the count: two side-by-side cells of the same height in B, like A's.
  expect(cellsB.map((cell) => cell.pane)).toEqual(["p1", "p2"]);
  expect(cellsB[0]!.y).toBe(cellsB[1]!.y);
  expect(cellsB[1]!.x).toBeGreaterThan(cellsB[0]!.x + cellsB[0]!.width - 2);
  expect(Math.abs(cellsB[0]!.width - cellsB[1]!.width)).toBeLessThanOrEqual(2);
  expect(cellsA.map((cell) => cell.pane)).toEqual(["p1", "p2"]);
  test.info().annotations.push({ type: "measured", description: `split reached B in ${elapsed} ms; A ${JSON.stringify(cellsA)}; B ${JSON.stringify(cellsB)}` });

  // B kept its own view through it.
  await expect(b.getByTestId("toggle-sidebar")).toHaveAttribute("aria-pressed", "false");
  await expect(b.locator('[data-pdmux-pane="p2"][data-pdmux-focused="true"]')).toHaveCount(1);

  await a.waitForTimeout(1_500);
  expect(rereads, "A read its own change back").toEqual([]);
  expect(await a.locator('[data-pdmux-pane="p1"]').evaluate((element) => (element as HTMLElement & { marked?: boolean }).marked === true), "A redrew its pane").toBe(true);

  // B now changes only its own view (the git dock). That must not undo A's split on the server.
  await b.getByTestId("toggle-dock").click();
  await expect.poll(async () => ((await readLayout(request))?.payload as { dockOpen?: boolean }).dockOpen, { timeout: 3_000 }).toBe(true);
  expect(((await readLayout(request))?.payload as { mode?: string }).mode).toBe("split2");
  await expect(a.getByTestId("toggle-dock")).toHaveAttribute("aria-pressed", "false");
  expect((await grid(a)).length).toBe(2);
});
