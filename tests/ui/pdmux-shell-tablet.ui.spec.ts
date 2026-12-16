import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { mockHost } from "../helpers/fleet";
import { text } from "../helpers/catalogue";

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

      // The list's head: the search, the filter and the add button were 25px, 28px and 28px tall.
      await page.getByTestId("toggle-sidebar").click();
      for (const id of ["session-list-search", "session-list-filter", "shell-hosts-add"]) {
        const box = await page.getByTestId(id).boundingBox();
        expect(box, `list ${id}`).not.toBeNull();
        expect(box!.height, `list ${id} height`).toBeGreaterThanOrEqual(44);
        if (id !== "session-list-search") expect(box!.width, `list ${id} width`).toBeGreaterThanOrEqual(44);
      }
      await page.getByTestId("toggle-sidebar").click();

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

/** Four sessions on one host, so a 2x2 grid has four heads with their buttons. */
const GRID_SESSIONS = ["one", "two", "three", "four"].map((name, index) => ({
  name,
  backend: "native" as const,
  sessionId: `00000000-0000-4000-8000-0000000000f${index}`,
  attached: 0,
  windows: 1,
}));
const GRID_HOST = mockHost("tablet-grid-host", { agentVersion: "1.5.0", agentVersionState: "current", sessions: GRID_SESSIONS });

/** A four-cell grid of the sessions above; with `panes` under four, the cells after them are empty. */
async function openGrid(page: Page, request: Parameters<typeof writeLayout>[0], width: number, height: number, panes = 4): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [GRID_HOST] }) : route.fallback()));
  const slots = GRID_SESSIONS.slice(0, panes).map((session, index) => ({
    id: `tablet-head-${index}`,
    hostId: GRID_HOST.id as string,
    kind: "attach" as const,
    backend: "native" as const,
    session: session.name,
    sessionId: session.sessionId,
    ...(index === 0
      ? { label: "Checkout API release train for the european storefront and its pa", tags: ["production-eu-west-1", "on-call", "customer-facing", "blue-green", "canary-5-percent", "needs-review"].map((name) => ({ name, color: "#2563eb" })) }
      : {}),
  }));
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots, focusId: slots[0].id, zoomId: null, sidebarOpen: false, dockOpen: false, filesOpen: false },
  });
  await page.setViewportSize({ width, height });
  await ready(page, "/terminals");
  await expect(page.locator("[data-pdmux-grid] .pdmux-pane > .pdmux-pane-head")).toHaveCount(4);
  // The tags are drawn once they have been measured.
  await page.locator("[data-pdmux-grid] [data-pdmux-tags-ready]").first().waitFor({ state: "attached" });
  await page.mouse.move(1, height - 1);
}

/** Every pane head's height, and every drawn control that leaves its head. */
async function paneHeads(page: Page): Promise<{ heights: number[]; outside: string[]; controls: number }> {
  return page.evaluate(() => {
    const heads = [...document.querySelectorAll("[data-pdmux-grid] .pdmux-pane > .pdmux-pane-head")].filter((head) => head.getClientRects().length > 0);
    const outside: string[] = [];
    let controls = 0;
    for (const head of heads) {
      const box = head.getBoundingClientRect();
      for (const control of head.querySelectorAll("button, a, [role='button']")) {
        if (control.closest("[data-pdmux-measure]") || control.getClientRects().length === 0) continue;
        controls += 1;
        const rect = control.getBoundingClientRect();
        if (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5 || rect.left < box.left - 0.5 || rect.right > box.right + 0.5)
          outside.push(`${control.getAttribute("aria-label") ?? control.tagName} ${Math.round(rect.width)}x${Math.round(rect.height)} in a ${Math.round(box.height)}px head`);
      }
    }
    return { heights: heads.map((head) => Math.round(head.getBoundingClientRect().height * 10) / 10), outside, controls };
  });
}

/**
 * The pane heads on touch (2026-12). The head is 28px for a mouse (`[TC-PDUI-264]`), and its buttons
 * are 44px for a finger, so on a tablet's grid they hung 8px out of the head on each side, over the
 * toolbar's line. Measured before (820x1180, touch): heads 28px, the buttons 28x28 in the app and
 * the empty cell's 44x44 out of its head.
 */
test.describe("[TC-PDUI-281] pane heads on touch", () => {
  test.use({ hasTouch: true, userAgent: IPAD_UA });

  for (const [width, height] of [[820, 1180], [890, 626]] as const) {
    test(`[TC-PDUI-281] every head is 44px and holds its 44px buttons at ${width}x${height}`, async ({ page, request }) => {
      test.setTimeout(60_000);
      await openGrid(page, request, width, height);
      const heads = await paneHeads(page);
      await page.screenshot({ path: test.info().outputPath(`${width}x${height}-touch-heads.png`) });
      expect(heads.heights).toEqual([44, 44, 44, 44]);
      expect(heads.controls, "buttons in the heads").toBeGreaterThanOrEqual(4);
      expect(heads.outside, "controls outside their head").toEqual([]);
      const buttons = await page.locator("[data-pdmux-grid] .pdmux-pane-head [data-pdmux-pane-more]").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
      for (const buttonWidth of buttons) expect(buttonWidth, "a head button is a fingertip wide").toBeGreaterThanOrEqual(44);
      // Still one line: the long name and its six tags give way inside the head.
      const caption = await page.locator("[data-pdmux-grid] .pdmux-pane-head .pdmux-pane-caption").first().boundingBox();
      expect(caption!.height, "the head's caption is one line").toBeLessThanOrEqual(24);
    });
  }
});

/**
 * An empty cell's head on touch (2026-12-14). Its buttons (assign a terminal, close the cell) are the
 * package's `.pdmux-ico`, which a coarse pointer made 44px wide and 40px tall. Measured before
 * (820x1180, touch): the assign button 44x40 in a 44px head.
 */
test.describe("[TC-PDUI-285] an empty cell's head on touch", () => {
  test.use({ hasTouch: true, userAgent: IPAD_UA });

  test("[TC-PDUI-285] the empty cell's buttons are 44px each way inside its head", async ({ page, request }) => {
    test.setTimeout(60_000);
    await openGrid(page, request, 820, 1180, 3);
    const empty = page.locator("[data-pdmux-grid] .pdmux-pane-empty > .pdmux-pane-head");
    await expect(empty).toHaveCount(1);
    await page.screenshot({ path: test.info().outputPath("820x1180-touch-empty-cell.png") });
    const buttons = await empty.locator("button").evaluateAll((nodes) =>
      nodes.filter((node) => node.getClientRects().length > 0).map((node) => {
        const box = node.getBoundingClientRect();
        return { name: node.getAttribute("aria-label") ?? "", w: box.width, h: box.height };
      }),
    );
    expect(buttons.length, "the empty cell's buttons").toBeGreaterThanOrEqual(1);
    expect(buttons.filter((button) => Math.min(button.w, button.h) < 43.5).map((button) => `${button.name} ${button.w}x${button.h}`), "under 44px").toEqual([]);
    expect((await paneHeads(page)).outside, "controls outside their head").toEqual([]);
  });
});

/** Picks a split in the toolbar: its button, or the menu the buttons fold into. */
async function pickMode(page: Page, mode: "tab" | "split4"): Promise<void> {
  const button = page.getByTestId(`mode-${mode}`);
  if (await button.isVisible()) await button.click();
  else {
    await page.getByTestId("mode-menu").click();
    await page.getByTestId(`mode-menu-${mode}`).click();
  }
  await expect(page.locator("[data-pdmux-grid]")).toHaveAttribute("data-pdmux-mode", mode);
}

/** How far under each drawn terminal its pane ends: what the input line and the key row take. */
async function underTerminals(page: Page): Promise<number[]> {
  return page.locator("[data-pdmux-grid] [data-pdmux-pane]:not([hidden])").evaluateAll((panes) =>
    panes.filter((pane) => pane.getClientRects().length > 0).map((pane) => {
      const surface = pane.querySelector("[data-pdmux-surface]")!.getBoundingClientRect();
      return Math.round(pane.getBoundingClientRect().bottom - surface.bottom);
    }),
  );
}

/**
 * The input line and the key row on an unfolded foldable phone (2026-12). It splits like a desktop
 * and is pressed by a finger, so the pane focused in the single view kept both rows after the switch
 * to four. They belong to the one terminal on screen.
 */
test.describe("[TC-PDTERM-222] the touch rows in a split", () => {
  test.use({ hasTouch: true, userAgent: PHONE_UA });

  for (const [width, height] of [[890, 626], [626, 890]] as const) {
    test(`[TC-PDTERM-222] four terminals have no input line or keys, one or a zoomed one has, at ${width}x${height}`, async ({ page, request }) => {
      test.setTimeout(60_000);
      const line = page.getByTestId("terminal-composer-input");
      const keys = page.getByTestId("terminal-keys");
      const first = page.locator("[data-pdmux-pane='tablet-head-0']");
      const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${width}x${height}-${name}.png`) });

      await openGrid(page, request, width, height);
      await pickMode(page, "tab");
      await expect(line).toBeVisible();
      await expect(keys).toBeVisible();
      expect((await underTerminals(page))[0], "the two rows are under the one terminal").toBeGreaterThanOrEqual(88);
      await line.fill("half a line");
      // A tap on a connected terminal focuses its pane. This host is a stand-in, so the pane's own button does it.
      await first.locator("[data-pdmux-guard]").press("Enter");
      await expect(first).toHaveAttribute("data-pdmux-focused", "true");
      await shot("one");

      await pickMode(page, "split4");
      await expect(first, "the pane is still the chosen one").toHaveAttribute("data-pdmux-focused", "true");
      await shot("four");
      await expect(line).toHaveCount(0);
      await expect(keys).toHaveCount(0);
      await expect.poll(() => underTerminals(page), { message: "every terminal reaches the end of its pane" }).toHaveLength(4);
      for (const gap of await underTerminals(page)) expect(gap).toBeLessThanOrEqual(8);

      await first.locator("[data-pdmux-zoom]").click();
      await expect(line).toHaveValue("half a line");
      await expect(keys).toBeVisible();
      await shot("zoomed");
      await first.locator("[data-pdmux-zoom]").click();
      await expect(line).toHaveCount(0);

      await pickMode(page, "tab");
      await expect(line).toHaveValue("half a line");
    });
  }
});

test("[TC-PDUI-281] with a mouse the head stays 28px", async ({ page, request }) => {
  test.setTimeout(60_000);
  await openGrid(page, request, 890, 626);
  const heads = await paneHeads(page);
  expect(heads.heights).toEqual([28, 28, 28, 28]);
  expect(heads.outside, "controls outside their head").toEqual([]);
});

/** Each word the toolbar may fold: drawn whole, or folded and not drawn. Never a stub. */
async function toolbarWords(page: Page): Promise<{ fold: string; drawn: boolean; folded: boolean; cut: boolean; width: number; natural: number }[]> {
  return page.getByTestId("terminal-toolbar").evaluate((row) => {
    const box = row.getBoundingClientRect();
    // The word itself (a truncating span before 2026-12-13, the fold wrapper since).
    const words = [
      row.querySelector<HTMLElement>("[data-pdmux-toolbar-fold='status']") ?? row.querySelector<HTMLElement>("[data-testid='relay-status']"),
      row.querySelector<HTMLElement>("[data-pdmux-toolbar-fold='layout']") ?? row.querySelector<HTMLElement>("[data-testid='layout-menu-name']"),
    ];
    return words.map((word, index) => {
      if (!word) return { fold: index === 0 ? "missing status" : "missing layout", drawn: false, folded: false, cut: false, width: 0, natural: 0 };
      const rect = word.getBoundingClientRect();
      const drawn = word.getClientRects().length > 0 && rect.width > 0;
      const inner = [word, ...word.querySelectorAll<HTMLElement>("*")];
      return {
        fold: index === 0 ? "status" : "layout",
        drawn,
        folded: word.hasAttribute("data-folded"),
        // Cut: an ellipsis inside it (a truncating child is cut when it holds less than its text), or past the row.
        cut: drawn && (inner.some((node) => node.scrollWidth > node.clientWidth + 0.5) || rect.right > box.right + 0.5 || rect.left < box.left - 0.5),
        width: Math.round(rect.width),
        natural: Math.round(word.scrollWidth),
      };
    });
  });
}

/**
 * The toolbar's words on a touch tablet (2026-12-13, capture of this branch). The relay's sentence
 * and the layout's name truncated beside the 44px controls: at 600x960 the sentence showed 28 of
 * 128px in Korean and 29 of 201px in English, at 890x626 the layout's name 10 of 43px. A word is
 * now whole or folded to its icon, with its accessible name kept.
 */
test.describe("[TC-PDWEB-137] toolbar words on touch", () => {
  test.use({ hasTouch: true, userAgent: IPAD_UA });

  for (const language of ["en", "ko"] as const) {
    test(`[TC-PDWEB-137] the relay's sentence and the layout's name are whole or icons (${language})`, async ({ page, request, baseURL }) => {
      test.setTimeout(120_000);
      await page.context().addCookies([{ name: "locale", value: language, url: baseURL! }]);
      // Every relay socket is closed as it opens: the toolbar says the relay is reconnecting.
      await page.routeWebSocket(/\/terminal\/ws/, (socket) => socket.close());
      const sentence = text(language, "dash.terminal.reconnecting");
      for (const [width, height] of [[600, 960], [890, 626], [744, 1133], [1440, 900]] as const) {
        await openGrid(page, request, width, height);
        const status = page.getByTestId("relay-status");
        await expect(status, `${width}x${height}: no reconnecting status to measure`).toBeVisible({ timeout: 20_000 });
        await expect(status).toHaveAccessibleName(sentence);
        await expect(page.getByTestId("layout-menu")).toHaveAccessibleName(/.+/);
        const words = await toolbarWords(page);
        const row = await toolbar(page);
        await page.getByTestId("terminal-toolbar").screenshot({ path: test.info().outputPath(`${language}-${width}x${height}-toolbar.png`) });
        expect(words.map((word) => word.fold), `${width}x${height}: the words`).toEqual(["status", "layout"]);
        for (const word of words) {
          expect(word.cut, `${language} ${width}x${height}: the ${word.fold} word is cut, ${word.width} of ${word.natural}px`).toBe(false);
          expect(word.folded && word.drawn, `${language} ${width}x${height}: the ${word.fold} word is folded and drawn`).toBe(false);
        }
        expect(row.overflow, `${width}x${height}: the row overflows`).toBeLessThanOrEqual(0);
        expect(row.broken, `${width}x${height}: controls`).toEqual([]);
        // With room nothing folds.
        if (width === 1440) for (const word of words) expect(word.drawn, `1440: the ${word.fold} word folded with room`).toBe(true);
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

/**
 * A phone's user agent on a wide screen with no cookie yet: the server can only guess the phone. Its
 * first paint was the phone's markup in the desktop grid, the phone's header squeezed into the 56px
 * rail track (2026-12, 890x626). Now the shell names the markup it drew (`data-pdmux-shell`) and the
 * desktop grid skips a shell that says `stacked`, so the first paint is the whole phone shell, and
 * hydration swaps markup and grid together.
 */
test.describe("[TC-PDWEB-135] first visit", () => {
  test.use({ hasTouch: true, userAgent: PHONE_UA, extraHTTPHeaders: { "sec-ch-ua-mobile": "?1" } });

  test("[TC-PDWEB-135] a phone's user agent on a wide screen paints the phone shell, then hydration draws the desktop", async ({ browser, page, e2eState }) => {
    test.setTimeout(60_000);
    // The server's paint alone: no script runs, so nothing after the HTML moves anything.
    const still = await browser.newContext({
      storageState: e2eState,
      viewport: { width: 890, height: 626 },
      userAgent: PHONE_UA,
      hasTouch: true,
      javaScriptEnabled: false,
      extraHTTPHeaders: { "sec-ch-ua-mobile": "?1" },
    });
    try {
      const first = await still.newPage();
      await first.goto("/terminals");
      const html = await first.content();
      expect(html).toContain('data-pdmux-region="phone-head"');
      expect(html).not.toContain('data-testid="shell-rail"');
      expect(html).toContain('data-pdmux-shell="stacked"');
      await first.screenshot({ path: test.info().outputPath("890x626-phone-ua-server-paint.png") });
      const head = await first.getByTestId("phone-terminal-head").boundingBox();
      expect(head, "the phone's header is drawn").not.toBeNull();
      expect(head!.x, "the phone's header starts at the left edge").toBe(0);
      expect(head!.width, "the phone's header is the window's width, not the rail's").toBe(890);
      const tabs = await first.getByTestId("shell-tabs").boundingBox();
      expect(tabs?.width, "the bottom tabs are drawn across the window").toBe(890);
    } finally {
      await still.close();
    }

    // The same visit with script: hydration measures the window and draws the desktop shell.
    await page.context().clearCookies({ name: "pdmux_shell" });
    await page.setViewportSize({ width: 890, height: 626 });
    await ready(page, "/terminals");
    await expect(page.getByTestId("shell-rail")).toBeVisible();
    await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-pdmux-shell", "wide");
    await expect(page.getByTestId("phone-terminal-head")).toHaveCount(0);
    expect((await shell(page)).rail).toBe(56);
    await expect.poll(() => page.evaluate(() => document.cookie.split("; ").find((entry) => entry.startsWith("pdmux_shell=")) ?? "")).toBe("pdmux_shell=wide");
  });
});
