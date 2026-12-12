import { devices, type Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { readLayout, seedSoloPane, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";

/**
 * The phone's shell after the 2026-12 redesign (B): four places in the tab bar (home, terminals,
 * workflows when on, hosts), and the terminal's header holding the session on screen, the Git and
 * Files toggles and the pane's own buttons. The pane head and the page buttons are gone, and the
 * terminal takes what they took.
 *
 * Measured before (390×844, the toolbar, the pane head and the margins): the terminal's body was
 * 581px, 69% of the screen. The targets are 75% at 390×844 and 65% at 320×568.
 * Engine: this project's Chromium with the iPhone's UA, touch and coarse pointer; WebKit is opt-in.
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, locale: "ko-KR" });

interface HostRow { id: string; online: boolean; enabled: boolean }

let saved: SavedLayout | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  const host = hosts.find((row) => row.online && row.enabled) ?? hosts.find((row) => row.enabled);
  test.skip(!host, "no host to put a pane on");
  // The worker's own session: never a pane another worker or a person types into.
  await seedSoloPane(request, saved, { id: "phone-shell", hostId: host!.id, kind: "new", session: workerSession() });
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

async function bodyRatio(page: Page): Promise<number> {
  const body = page.locator("[data-pdmux-pane]:not([hidden]) .pdmux-pane-body");
  await expect(body).toBeVisible();
  const box = (await body.boundingBox())!;
  return box.height / page.viewportSize()!.height;
}

test("[TC-PDWEB-089] a phone's tabs are the places, the terminal header holds Git and Files, and the terminal takes the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Workflows switched off: three places (the four-tab case is the next test).
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  const shell = page.getByTestId("dashboard-shell");
  await expect(shell).toHaveAttribute("data-view", "terminal");

  // The tabs: the places, each at least 52px tall and the full bar on screen.
  const tabs = await page.locator("[data-testid='shell-tabs'] [data-testid^='shell-tab-']:not([data-testid='shell-tab-count'])").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { id: (node as HTMLElement).dataset.testid, height: box.height, bottom: box.bottom };
    }),
  );
  expect(tabs.map((tab) => tab.id)).toEqual(["shell-tab-home", "shell-tab-terminal", "shell-tab-hosts"]);
  for (const tab of tabs) {
    expect(tab.height, `${tab.id} is under 52px`).toBeGreaterThanOrEqual(52);
    expect(tab.bottom).toBeLessThanOrEqual(844 + 0.5);
  }
  await expect(page.locator("[data-testid='shell-tab-git'], [data-testid='shell-tab-files']")).toHaveCount(0);

  // The header: no toolbar and no pane head over the terminal; every header control a fingertip.
  const head = page.getByTestId("phone-terminal-head");
  await expect(head).toBeVisible();
  await expect(page.getByTestId("terminal-toolbar")).toHaveCount(0);
  await expect(page.locator("[data-pdmux-pane]:not([hidden]) .pdmux-pane-head")).toBeHidden();
  const controls = await head.locator("button").evaluateAll((nodes) =>
    nodes.filter((node) => node.getClientRects().length).map((node) => ({ name: node.getAttribute("aria-label") ?? node.textContent, w: node.getBoundingClientRect().width, h: node.getBoundingClientRect().height })),
  );
  expect(controls.length).toBeGreaterThanOrEqual(4);
  expect(controls.filter((control) => Math.min(control.w, control.h) < 44), "header controls under 44px").toEqual([]);

  // The terminal's share of the screen.
  const tall = await bodyRatio(page);
  expect(tall, "the terminal's body at 390×844").toBeGreaterThanOrEqual(0.75);

  // Git and Files are toggles: on shows the region under the same header, again returns.
  for (const view of ["git", "files"] as const) {
    const toggle = page.getByTestId(`phone-toggle-${view}`);
    await toggle.click();
    await expect(shell).toHaveAttribute("data-view", view);
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(head).toBeVisible();
    await expect(page.getByTestId("shell-tab-terminal")).toHaveAttribute("aria-current", "page");
    await toggle.click();
    await expect(shell).toHaveAttribute("data-view", "terminal");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
  }

  // The session sheet: the same toggles, the add button and the sessions, all fingertip rows.
  await page.getByTestId("phone-session-button").click();
  const sheet = page.getByTestId("phone-session-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("phone-add-terminal")).toBeVisible();
  const rows = await sheet.locator("[data-pdmux-phone-session], [data-testid$='-sheet'], [data-testid='phone-add-terminal']").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
  expect(rows.length).toBeGreaterThanOrEqual(3);
  expect(Math.min(...rows), "a sheet row under 44px").toBeGreaterThanOrEqual(44);
  await sheet.getByTestId("phone-toggle-git-sheet").click();
  await expect(shell).toHaveAttribute("data-view", "git");
  await expect(sheet).toBeHidden();
  await page.getByTestId("phone-toggle-git").click();
  await expect(shell).toHaveAttribute("data-view", "terminal");

  // The smallest common phone.
  await page.setViewportSize({ width: 320, height: 568 });
  await expect.poll(() => bodyRatio(page), { message: "the terminal's body at 320×568" }).toBeGreaterThanOrEqual(0.65);
});

test("[TC-PDWEB-089] with workflows switched on the bar has four places, each a fingertip at 320", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await mockWorkflowsSwitch(page, true);
  await ready(page, "/terminals");
  const tabs = await page.locator("[data-testid='shell-tabs'] [data-testid^='shell-tab-']:not([data-testid='shell-tab-count'])").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { id: (node as HTMLElement).dataset.testid, width: box.width, height: box.height, clear: hit !== null && node.contains(hit) };
    }),
  );
  expect(tabs.map((tab) => tab.id)).toEqual(["shell-tab-home", "shell-tab-terminal", "shell-tab-workflows", "shell-tab-hosts"]);
  for (const tab of tabs) {
    expect(tab.height, `${tab.id} is under 52px`).toBeGreaterThanOrEqual(52);
    expect(tab.width, `${tab.id} is under 44px wide`).toBeGreaterThanOrEqual(44);
    expect(tab.clear, `${tab.id} is covered`).toBe(true);
  }
  await page.getByTestId("shell-tab-workflows").click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page.getByTestId("shell-tab-workflows")).toHaveAttribute("aria-current", "page");
});
