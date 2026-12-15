import type { Browser, BrowserContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";

/**
 * Three real windows of one account change one layout within a second of each other: adding a
 * shell, closing a pane and dragging one (a real drag). After every round all windows and the
 * server show the same panes, none lost, none twice, a closed one stays closed.
 *
 * Every round is logged: what each window did and how long it took, then what each window and
 * the server show. A round that does not settle is a finding with its log, not a test timeout:
 * each step has its own short limit, so the run ends inside two minutes either way.
 */
/** One action's limit: a stuck click is logged as that window's failure in its round. */
const STEP = 5_000;
/** How long the windows and the server get to agree after a round. */
const SETTLE = 8_000;
let saved: SavedLayout | null = null;
let hostId = "";
const contexts: BrowserContext[] = [];

test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  hostId = hosts[0]?.id ?? "";
  test.skip(!hostId, "no host");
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

/** `cell:pane` for every pane in the grid, by cell. */
const cellsOf = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-pdmux-grid] [data-pdmux-cell][data-pdmux-pane]")]
      .map((el) => `${el.dataset.pdmuxCell}:${el.dataset.pdmuxPane}`)
      .sort((a, b) => Number(a.split(":")[0]) - Number(b.split(":")[0])),
  );
const serverCells = (payload: unknown): string[] =>
  ((payload as { slots?: Array<{ id: string } | null> }).slots ?? []).flatMap((slot, at) => (slot ? [`${at}:${slot.id}`] : []));
const idsOf = (cells: string[]): string[] => cells.map((cell) => cell.split(":")[1]!);

async function addPane(page: Page): Promise<void> {
  // The cell's own button: the header's assign button shows only under the pointer (a click on it waited for it to appear).
  await page.locator("[data-pdmux-grid] [data-pdmux-cell]:not([data-pdmux-pane]):not([hidden]) .pdmux-cell-button").first().click({ timeout: STEP });
  const picker = page.locator('[data-pdmux-popover="target-picker"]');
  await expect(picker).toBeVisible({ timeout: STEP });
  const host = picker.locator(`[data-pdmux-host="${hostId}"]`);
  if (await host.count()) await host.click({ timeout: STEP });
  await picker.locator('[data-pdmux-action="shell"]').click({ timeout: STEP });
}
async function closePane(page: Page, id: string): Promise<void> {
  const pane = page.locator(`[data-pdmux-pane='${id}']`);
  await pane.hover({ timeout: STEP });
  await pane.locator("[data-pdmux-pane-more]").click({ timeout: STEP });
  await page.locator("[data-testid='pane-actions-menu'] [data-pdmux-close]").click({ timeout: STEP });
  await page.locator("[data-testid='pane-close-confirm-confirm']").click({ timeout: STEP });
}
async function dragPane(page: Page, id: string, toCell: string): Promise<void> {
  const from = (await page.locator(`[data-pdmux-pane='${id}'] .pdmux-pane-head`).boundingBox({ timeout: STEP }))!;
  const to = (await page.locator(`[data-pdmux-grid] [data-pdmux-cell="${toCell}"]`).first().boundingBox({ timeout: STEP }))!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 30, from.y + from.height / 2 + 30, { steps: 5 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();
}

type Act = "add" | "close" | "drag";
// Each window does one thing per round, 150 ms apart; two adds at once are two shells (one id each).
const ROUNDS: Act[][] = [
  ["add", "close", "drag"],
  ["drag", "add", "close"],
  ["close", "drag", "add"],
  ["add", "add", "drag"],
  ["add", "add", "close"],
  ["drag", "close", "add"],
];

test("[TC-PDTERM-219] three windows add, close and drag panes of one layout at once and end equal", async ({ browser, request, e2eState }) => {
  test.setTimeout(120_000);
  const slot = (id: string): Record<string, unknown> => ({ id, hostId, kind: "attach", session: `three-${id}` });
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { mode: "split9", page: 0, slots: ["p1", "p2", "p3", "p4"].map(slot), focusId: null, zoomId: null, sidebarOpen: true, dockOpen: false, filesOpen: false },
  });
  const windows = [await screen(browser, e2eState), await screen(browser, e2eState), await screen(browser, e2eState)];
  for (const page of windows) await expect.poll(async () => (await cellsOf(page)).length, { timeout: 20_000 }).toBe(4);
  const problems: string[] = [];
  const log: unknown[] = [];
  for (const [round, acts] of ROUNDS.entries()) {
    const before = await cellsOf(windows[0]!);
    const ids = idsOf(before);
    const closed = ids[ids.length - 1]!;
    const dragFrom = ids[0]!;
    const dragTo = String(Math.max(...before.map((cell) => Number(cell.split(":")[0]))) + 1);
    const did: string[] = [];
    await Promise.all(acts.map(async (act, i) => {
      await windows[i]!.waitForTimeout(i * 150);
      const began = Date.now();
      try {
        if (act === "add") await addPane(windows[i]!);
        else if (act === "close") await closePane(windows[i]!, closed);
        else await dragPane(windows[i]!, dragFrom, dragTo);
        did[i] = `w${i} ${act}${act === "close" ? ` ${closed}` : act === "drag" ? ` ${dragFrom}->${dragTo}` : ""} ok ${Date.now() - began}ms`;
      } catch (error) {
        did[i] = `w${i} ${act} FAILED ${Date.now() - began}ms: ${String(error).split("\n")[0]!.slice(0, 160)}`;
        problems.push(`round ${round}: ${did[i]}`);
      }
    }));
    const adds = acts.filter((act, i) => act === "add" && did[i]!.includes(" ok ")).length;
    const closes = acts.some((act, i) => act === "close" && did[i]!.includes(" ok ")) ? 1 : 0;
    let state: { server: string[]; windows: string[][] } = { server: [], windows: [] };
    const settled = Date.now();
    let agreed = false;
    while (Date.now() - settled < SETTLE) {
      state = { server: serverCells((await readLayout(request))?.payload), windows: await Promise.all(windows.map(cellsOf)) };
      if (state.windows.every((cells) => JSON.stringify(cells) === JSON.stringify(state.server))) {
        agreed = true;
        break;
      }
      await windows[0]!.waitForTimeout(250);
    }
    const after = idsOf(state.server);
    const fresh = after.filter((id) => !ids.includes(id));
    const entry = { round, did, settleMs: Date.now() - settled, agreed, before, server: state.server, windows: state.windows };
    log.push(entry);
    console.log(`ROUND ${round}: ${did.join(" | ")}\n  before ${before.join(" ")}\n  server ${state.server.join(" ")}\n${state.windows.map((cells, w) => `  w${w}     ${cells.join(" ")}`).join("\n")}\n  ${agreed ? "agreed" : "DIFFER"} after ${entry.settleMs}ms`);
    if (!agreed) problems.push(`round ${round}: windows and server differ after ${SETTLE}ms`);
    if (new Set(after).size !== after.length) problems.push(`round ${round}: a pane is shown twice ${after.join(" ")}`);
    if (closes && after.includes(closed)) problems.push(`round ${round}: closed pane ${closed} is back`);
    const lost = ids.filter((id) => id !== (closes ? closed : "") && !after.includes(id));
    if (lost.length) problems.push(`round ${round}: lost ${lost.join(" ")}`);
    if (fresh.length !== adds) problems.push(`round ${round}: ${adds} added, ${fresh.length} new (${fresh.join(" ")})`);
  }
  await test.info().attach("rounds.json", { body: JSON.stringify(log, null, 1), contentType: "application/json" });
  expect(problems).toEqual([]);
});
