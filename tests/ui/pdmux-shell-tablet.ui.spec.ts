import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { mockHost } from "../helpers/fleet";

/**
 * Which shell a window gets (2026-12). The phone shell (bottom tabs, one pane) was every window
 * under 900px, so an upright tablet (744 to 834px) and an unfolded foldable phone (about 890x626,
 * phone user agent) had a phone's single pane on a screen twice as wide. Now the phone shell is a
 * window under 600px, or under 900px and at most 480px tall (`SHELL_STACKED_QUERY`); everything else
 * gets the rail, the toolbar and the saved split.
 *
 * Measured before (2026-12-13, Chromium, this stack): at 600x960 up to 890x510 every size drew the
 * bottom tabs and one cell the full width of the window, no rail and no toolbar.
 */

const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const PHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

/** The longest names the list and the toolbar meet. */
const LONG = mockHost("tablet-build-server-with-a-very-long-name-for-the-column-0001", {
  agentVersion: "1.5.0",
  agentVersionState: "current",
  sessions: [
    {
      name: "a-session-whose-name-is-much-longer-than-any-column-can-show-at-once",
      backend: "native",
      sessionId: "00000000-0000-4000-8000-0000000000e1",
      attached: 0,
      windows: 1,
    },
  ],
});
const SHORT = mockHost("tablet-web", { sortOrder: 1, agentVersion: "1.5.0", agentVersionState: "current" });

const WIDE_SIZES = [
  [600, 960], [626, 890], [673, 841], [744, 1133], [768, 1024], [820, 1180], [834, 1194], [884, 1104], [890, 626], [890, 510], [720, 481],
] as const;
const PHONE_SIZES = [[320, 568], [390, 844], [430, 932], [599, 900], [844, 390], [899, 480], [720, 480]] as const;

let saved: SavedLayout | null = null;
test.beforeEach(async ({ page, request }) => {
  saved = await readLayout(request);
  // Two panes and the list saved open: the overlay range must still start with the list closed.
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split2", page: 0, slots: [], zoomId: null, sidebarOpen: true, dockOpen: false, filesOpen: false },
  });
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [LONG, SHORT] }) : route.fallback()));
  // The approvals inbox is the widest thing the toolbar can carry; measure with it.
  await mockWorkflowsSwitch(page, true);
  await page.route("**/api/workflows/approvals", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { approvals: [] } }) : route.fallback()));
});
test.afterEach(async ({ page, request }) => {
  await page.close();
  await writeLayout(request, saved);
});

interface Shell {
  rail: number;
  tabs: boolean;
  cells: number[];
  list: boolean;
  docOverflow: number;
}

async function shell(page: Page): Promise<Shell> {
  return page.evaluate(() => {
    const shown = (element: Element | null): DOMRect | null => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.display !== "none" && style.visibility !== "hidden" ? box : null;
    };
    return {
      rail: shown(document.querySelector("[data-testid='shell-rail']"))?.width ?? 0,
      tabs: Boolean(shown(document.querySelector("[data-testid='shell-tabs']"))),
      cells: [...document.querySelectorAll("[data-pdmux-grid] [data-pdmux-cell]")].flatMap((cell) => {
        const box = shown(cell);
        return box ? [Math.round(box.width)] : [];
      }),
      list: Boolean(shown(document.querySelector("[data-pdmux-sidebar]"))),
      docOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
}

interface Toolbar {
  height: number;
  overflow: number;
  /** Controls that leave the row or overlap the one before them. */
  broken: string[];
  controls: { id: string; width: number; height: number }[];
}

async function toolbar(page: Page): Promise<Toolbar> {
  return page.getByTestId("terminal-toolbar").evaluate((row) => {
    const box = row.getBoundingClientRect();
    const controls = [...row.querySelectorAll("button, a")]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ element, rect }) => rect.width > 0 && getComputedStyle(element).visibility !== "hidden")
      .sort((a, b) => a.rect.left - b.rect.left);
    const broken: string[] = [];
    let right = box.left;
    for (const { element, rect } of controls) {
      const id = element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? "?";
      if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) broken.push(`${id} leaves the row`);
      if (rect.left < right - 0.5) broken.push(`${id} overlaps the control before it`);
      right = Math.max(right, rect.right);
    }
    return {
      height: Math.round(box.height),
      overflow: row.scrollWidth - row.clientWidth,
      broken,
      controls: controls.map(({ element, rect }) => ({
        id: element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? "?",
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })),
    };
  });
}

/** The desktop shell at this size: rail, no tabs, one toolbar row, the saved two panes, floating columns. */
async function expectWideShell(page: Page, label: string, rowHeight: number): Promise<void> {
  // The previous size's last toggle saves the layout with a delay; if the page loaded before that
  // save landed, the dock comes back open. Start from a closed dock either way.
  const dockToggle = page.getByTestId("toggle-dock");
  if ((await dockToggle.getAttribute("aria-pressed")) === "true") await dockToggle.click();
  await expect(dockToggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-pdmux-region='dock']")).toBeHidden();
  const before = await shell(page);
  expect(before.rail, `${label}: the rail`).toBe(56);
  expect(before.tabs, `${label}: no bottom tabs`).toBe(false);
  expect(before.docOverflow, `${label}: the document does not scroll sideways`).toBeLessThanOrEqual(0);
  expect(before.cells, `${label}: the saved two panes`).toHaveLength(2);
  expect(before.list, `${label}: the list starts closed`).toBe(false);

  const row = await toolbar(page);
  expect(row.height, `${label}: one toolbar row`).toBe(rowHeight);
  expect(row.overflow, `${label}: the toolbar does not scroll`).toBeLessThanOrEqual(0);
  expect(row.broken, `${label}: ${JSON.stringify(row.controls)}`).toEqual([]);

  // The list and the dock open over the terminals: no pane changes width.
  await page.getByTestId("toggle-sidebar").click();
  await expect(page.locator("[data-pdmux-sidebar]")).toBeVisible();
  expect((await shell(page)).cells, `${label}: panes under the open list`).toEqual(before.cells);
  await page.getByTestId("toggle-sidebar").click();
  await expect(page.locator("[data-pdmux-sidebar]")).toBeHidden();
  await page.getByTestId("toggle-dock").click();
  await expect(page.locator("[data-pdmux-region='dock']")).toBeVisible();
  expect((await shell(page)).cells, `${label}: panes under the open dock`).toEqual(before.cells);
  await page.getByTestId("toggle-dock").click();
  await expect(page.locator("[data-pdmux-region='dock']")).toBeHidden();
}

test("[TC-PDWEB-134] an upright tablet or an unfolded foldable gets the desktop shell", async ({ page }) => {
  test.setTimeout(180_000);
  for (const [width, height] of WIDE_SIZES) {
    await page.setViewportSize({ width, height });
    await ready(page, "/terminals");
    await expectWideShell(page, `${width}x${height}`, 40);
  }
});

test.describe("touch", () => {
  test.use({ hasTouch: true, userAgent: IPAD_UA });

  for (const [width, height] of [[820, 1180], [600, 960], [890, 510]] as const) {
    test(`[TC-PDWEB-134] a finger gets 44px controls in the desktop shell at ${width}x${height}`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height });
      await ready(page, "/terminals");
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "a coarse pointer").toBe(true);
      await expectWideShell(page, `${width}x${height} touch`, 48);

      for (const control of (await toolbar(page)).controls) {
        expect(control.width, `toolbar ${control.id} width`).toBeGreaterThanOrEqual(44);
        expect(control.height, `toolbar ${control.id} height`).toBeGreaterThanOrEqual(44);
      }
      const rail = await page.locator("[data-testid='shell-rail'] a, [data-testid='shell-rail'] button").evaluateAll((nodes) =>
        nodes.map((node) => ({ id: node.getAttribute("data-testid") ?? "?", width: Math.round(node.getBoundingClientRect().width), height: Math.round(node.getBoundingClientRect().height) })),
      );
      expect(rail.length).toBeGreaterThanOrEqual(7);
      for (const control of rail) {
        expect(control.width, `rail ${control.id} width`).toBeGreaterThanOrEqual(44);
        expect(control.height, `rail ${control.id} height`).toBeGreaterThanOrEqual(44);
      }

      if (width === 600) {
        // 544px beside the rail cannot hold four 44px split buttons too: they fold into one menu.
        await expect(page.getByTestId("mode-split2")).toBeHidden();
        await page.getByTestId("mode-menu").click();
        await page.getByTestId("mode-menu-split4").click();
        await expect.poll(async () => (await shell(page)).cells.length).toBe(4);
      } else {
        await expect(page.getByTestId("mode-split2")).toBeVisible();
        await expect(page.getByTestId("mode-menu")).toBeHidden();
      }
    });
  }
});

test("[TC-PDWEB-135] a narrow or short window keeps the phone shell, and crossing the line keeps the page", async ({ page, request }) => {
  test.setTimeout(180_000);
  for (const [width, height] of PHONE_SIZES) {
    await page.setViewportSize({ width, height });
    await ready(page, "/terminals");
    const now = await shell(page);
    expect(now.tabs, `${width}x${height}: bottom tabs`).toBe(true);
    expect(now.rail, `${width}x${height}: no rail`).toBe(0);
    expect(now.cells, `${width}x${height}: one pane`).toHaveLength(1);
  }

  // Across the line, both ways, without loading the document again and without touching the saved split.
  await page.setViewportSize({ width: 590, height: 900 });
  await ready(page, "/terminals");
  await page.evaluate(() => ((window as unknown as { pdmuxSameDocument: boolean }).pdmuxSameDocument = true));
  const sameDocument = (): Promise<boolean> => page.evaluate(() => (window as unknown as { pdmuxSameDocument?: boolean }).pdmuxSameDocument === true);
  const steps: [number, number, boolean][] = [[660, 900, true], [590, 900, false], [660, 520, true], [660, 480, false], [660, 520, true]];
  for (const [width, height, wide] of steps) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => (await shell(page)).rail, `${width}x${height}`).toBe(wide ? 56 : 0);
    const now = await shell(page);
    expect(now.tabs, `${width}x${height}: tabs`).toBe(!wide);
    expect(now.cells, `${width}x${height}: panes`).toHaveLength(wide ? 2 : 1);
    expect(await sameDocument(), `${width}x${height}: the same document`).toBe(true);
  }
  expect((await readLayout(request))?.payload.mode, "the saved split").toBe("split2");
});

test("[TC-PDWEB-135] the server draws the shell the device measured, not the one its user agent suggests", async ({ page }) => {
  test.setTimeout(60_000);
  // The device writes what its media query resolved to.
  await page.setViewportSize({ width: 890, height: 626 });
  await ready(page, "/terminals");
  await expect.poll(() => page.evaluate(() => document.cookie.split("; ").find((entry) => entry.startsWith("pdmux_shell=")) ?? "")).toBe("pdmux_shell=wide");

  // A phone's user agent with that answer: the server's HTML already has the rail and the toolbar.
  const remembered = await (await page.request.get("/terminals", { headers: { "user-agent": PHONE_UA } })).text();
  expect(remembered).toContain('data-testid="shell-rail"');
  expect(remembered).toContain('data-testid="terminal-toolbar"');
  expect(remembered).not.toContain('data-pdmux-region="phone-head"');

  // Without it the user-agent guess still applies.
  await page.context().clearCookies({ name: "pdmux_shell" });
  const guessed = await (await page.request.get("/terminals", { headers: { "user-agent": PHONE_UA } })).text();
  expect(guessed).not.toContain('data-testid="shell-rail"');
  expect(guessed).toContain('data-pdmux-region="phone-head"');
});
