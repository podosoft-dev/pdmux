import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { mockAppearance } from "../helpers/appearance";

/**
 * Where the shell's columns go at each desktop width (2026-12 redesign, B), measured as the share
 * of the window the terminal cells get.
 *
 * Measured before (2026-12-12, phase 1, four empty cells): 1440×900 with the 300px column open
 * gave the cells 67%; at 900×640 opening the column narrowed every cell by 150px, and the dock by
 * another 210px.
 */

let saved: SavedLayout | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
});
test.afterEach(async ({ page, request }) => {
  await page.close();
  await writeLayout(request, saved);
});

/** Four cells and whatever columns the test asks for, written before the page renders. */
async function openGrid(page: Page, request: APIRequestContext, layout: Record<string, unknown>): Promise<void> {
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [], zoomId: null, sidebarOpen: false, dockOpen: false, filesOpen: false, ...layout },
  });
  await ready(page, "/terminals");
  await expect(page.locator("[data-pdmux-grid] [data-pdmux-cell]")).toHaveCount(4);
}

interface Cells {
  /** The cells' area over the window's. */
  ratio: number;
  widths: number[];
  list: { x: number; width: number; visible: boolean };
  dock: { x: number; width: number; visible: boolean };
}

async function cells(page: Page): Promise<Cells> {
  return page.evaluate(() => {
    const boxes = [...document.querySelectorAll("[data-pdmux-grid] [data-pdmux-cell]")].map((cell) => cell.getBoundingClientRect());
    const area = boxes.reduce((sum, box) => sum + box.width * box.height, 0);
    const shown = (selector: string): { x: number; width: number; visible: boolean } => {
      const element = document.querySelector(selector);
      const box = element?.getBoundingClientRect();
      const style = element ? getComputedStyle(element) : null;
      return { x: box?.x ?? 0, width: box?.width ?? 0, visible: Boolean(box && box.width > 0 && style?.visibility !== "hidden" && style?.display !== "none") };
    };
    return {
      ratio: area / (innerWidth * innerHeight),
      widths: boxes.map((box) => Math.round(box.width)),
      list: shown("[data-pdmux-sidebar]"),
      dock: shown("[data-pdmux-region='dock']"),
    };
  });
}

test.describe("[TC-PDWEB-078] at 1200px and wider the list sits beside the terminals", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the list is 232px with no splitter; the cells keep 80% closed and 68% open", async ({ page, request }) => {
    await openGrid(page, request, { sidebarOpen: false, sidebarWidth: 480 });
    const closed = await cells(page);
    expect(closed.list.visible).toBe(false);
    expect(closed.ratio, "the cells' share with the list closed").toBeGreaterThanOrEqual(0.8);

    await page.getByTestId("toggle-sidebar").click();
    await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-sidebar", "open");
    const open = await cells(page);
    // A saved width from the splitter's days is read and ignored.
    expect(open.list.width).toBe(232);
    expect(open.list.x).toBe(56);
    expect(open.ratio, "the cells' share with the list open").toBeGreaterThanOrEqual(0.68);
    await expect(page.locator("[data-pdmux-handle][data-pdmux-edge='leading']")).toHaveCount(0);
    // Beside, not over: the first cell starts where the list ends.
    const first = await page.locator("[data-pdmux-grid] [data-pdmux-cell]").first().boundingBox();
    expect(first!.x).toBeGreaterThanOrEqual(open.list.x + open.list.width);
    await page.screenshot({ path: test.info().outputPath("1440-list-open.png") });
  });

  test("other places have no list column", async ({ page, request }) => {
    await openGrid(page, request, { sidebarOpen: true });
    await page.getByTestId("shell-nav-dashboard").click();
    await expect(page).toHaveURL(/\/$/);
    expect((await cells(page)).list.visible, "the list stays beside the home page").toBe(false);
  });
});

test.describe("[TC-PDWEB-079] from 900 to 1199px the list and the dock open over the terminals", () => {
  test.use({ viewport: { width: 900, height: 640 } });

  test("the list starts closed though the wide window saved it open, and opening it or the dock moves no cell", async ({ page, request }) => {
    await openGrid(page, request, { sidebarOpen: true });
    const before = await cells(page);
    expect(before.list.visible, "the saved open list covers the terminals on arrival").toBe(false);
    expect(before.ratio, "the cells' share with nothing open").toBeGreaterThanOrEqual(0.8);

    await page.getByTestId("toggle-sidebar").click();
    await expect(page.getByTestId("toggle-sidebar")).toHaveAttribute("aria-pressed", "true");
    const floating = await cells(page);
    expect(floating.list.visible).toBe(true);
    expect(floating.list.x).toBe(56);
    expect(floating.list.width).toBe(232);
    expect(floating.widths, "opening the list changed a cell's width").toEqual(before.widths);
    await page.screenshot({ path: test.info().outputPath("900-list-float.png") });

    // It closes on Escape, and the saved layout still says open for a wide window.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("toggle-sidebar")).toHaveAttribute("aria-pressed", "false");
    expect((await cells(page)).list.visible).toBe(false);
    // …and on a press outside it.
    await page.getByTestId("toggle-sidebar").click();
    expect((await cells(page)).list.visible).toBe(true);
    await page.locator("[data-pdmux-grid] [data-pdmux-cell]").last().click({ position: { x: 20, y: 60 } });
    expect((await cells(page)).list.visible).toBe(false);

    await page.getByTestId("toggle-dock").click();
    await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-dock", "open");
    const docked = await cells(page);
    expect(docked.dock.visible).toBe(true);
    expect(docked.widths, "opening the dock changed a cell's width").toEqual(before.widths);
    expect(Math.round(docked.dock.x + docked.dock.width)).toBe(900);
    // The dock floats under the toolbar, so the button that closes it stays reachable.
    const toggle = await page.getByTestId("toggle-dock").boundingBox();
    const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-testid='toggle-dock']") !== null, { x: toggle!.x + toggle!.width / 2, y: toggle!.y + toggle!.height / 2 });
    expect(hit, "the dock covers its own toggle").toBe(true);
    await page.screenshot({ path: test.info().outputPath("900-dock-float.png") });
    await page.getByTestId("toggle-dock").click();
    await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-dock", "closed");
  });
});

/** Whether the topmost element at each point is inside `selector`'s element. */
async function onTop(page: Page, selector: string, points: "centre" | "edges"): Promise<boolean> {
  return page.evaluate(({ selector, points }) => {
    const element = document.querySelector(selector);
    if (!element) return false;
    const box = element.getBoundingClientRect();
    const at = points === "centre"
      ? [[box.x + box.width / 2, box.y + box.height / 2]]
      : [[box.left + 2, box.y + box.height / 2], [box.x + box.width / 2, box.y + box.height / 2], [box.right - 2, box.y + box.height / 2]];
    return at.every(([x, y]) => element.contains(document.elementFromPoint(x, y)));
  }, { selector, points });
}

test.describe("[TC-PDWEB-120] the floating list leaves the button that opened it pressable", () => {
  /**
   * Measured before (2026-12-13, the unpacked desktop app at 1023 and 900px): the open list ran
   * from y0, over the toolbar, and covered its own button (x64 y4, 32x32) and the left of the page
   * counter. It closed only with Escape or a press elsewhere. The dock already floated under the
   * toolbar; the list now does the same.
   */
  for (const width of [1023, 900]) {
    test(`at ${width}px`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 700 });
      await openGrid(page, request, { sidebarOpen: false, page: 0 });
      const toggle = page.getByTestId("toggle-sidebar");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      const row = page.locator("[data-pdmux-sidebar] [data-pdmux-host]").first();
      await expect(row).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`${width}-list-open.png`) });

      expect(await onTop(page, "[data-testid='toggle-sidebar']", "centre"), "the list covers its own button").toBe(true);
      expect(await onTop(page, "[data-testid='terminal-toolbar']", "edges"), "the list covers the toolbar").toBe(true);
      const list = (await page.locator("[data-pdmux-sidebar]").boundingBox())!;
      const box = (await row.boundingBox())!;
      expect(box.y >= list.y && box.y + box.height <= Math.min(list.y + list.height, 700), "the first host row is cut").toBe(true);
      expect(await onTop(page, "[data-pdmux-sidebar] [data-pdmux-host]", "centre"), "the first host row is covered").toBe(true);

      // The button closes what it opened.
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-list-float", "closed");
    });
  }
});

test.describe("[TC-PDUI-263] the terminal toolbar is one 40px row at every desktop width", () => {
  const cases = [
    { width: 900, height: 640, layout: {}, locale: "ko" },
    { width: 1200, height: 800, layout: { sidebarOpen: true, dockOpen: true }, locale: "ko" },
    { width: 1200, height: 800, layout: { sidebarOpen: true, dockOpen: true }, locale: "en" },
    { width: 1440, height: 900, layout: { sidebarOpen: true, dockOpen: true, filesOpen: true }, locale: "en" },
  ] as const;
  for (const { width, height, layout, locale } of cases) {
    test(`${width}x${height}, ${Object.keys(layout).join(" and ") || "nothing"} open, in ${locale}`, async ({ page, request, baseURL }) => {
      /**
       * Measured before (2026-12-12): at 1280 with the column and the dock open the toolbar wrapped
       * to two rows (32 + 32px with a 6px gap), and the second row held a single icon.
       */
      await page.setViewportSize({ width, height });
      await page.context().addCookies([{ name: "locale", value: locale, url: baseURL ?? "http://localhost:5001" }]);
      await openGrid(page, request, layout);
      const toolbar = page.getByTestId("terminal-toolbar");
      await toolbar.screenshot({ path: test.info().outputPath(`toolbar-${width}-${locale}.png`) });
      const probe = await toolbar.evaluate((bar) => {
        const box = bar.getBoundingClientRect();
        const controls = [...bar.querySelectorAll<HTMLElement>("button, [data-testid='page-indicator']")]
          .filter((control) => control.getClientRects().length > 0)
          .map((control) => {
            const rect = control.getBoundingClientRect();
            return { id: control.dataset.testid ?? control.getAttribute("aria-label") ?? "", top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
          });
        return { height: box.height, top: box.top, bottom: box.bottom, left: box.left, right: box.right, controls, overflow: bar.scrollWidth > bar.clientWidth + 0.5 };
      });
      expect(probe.height).toBe(40);
      expect(probe.overflow, "the toolbar's controls run past its end").toBe(false);
      for (const control of probe.controls) {
        expect(control.top >= probe.top - 0.5 && control.bottom <= probe.bottom + 0.5, `${control.id} is off the row`).toBe(true);
        expect(control.right <= probe.right + 0.5, `${control.id} is past the toolbar's end`).toBe(true);
      }
      // The panel toggles and the add button are there at every width.
      const ids = probe.controls.map((control) => control.id);
      for (const id of ["toggle-sidebar", "add-terminal", "toggle-dock", "toggle-files"]) expect(ids).toContain(id);
    });
  }
});

/** The fleet's online host, the suite's own one first. */
async function onlineHostId(request: APIRequestContext): Promise<string | null> {
  const response = await request.get("/api/hosts");
  if (!response.ok()) return null;
  const hosts = (await response.json()) as { id: string; label: string; online: boolean; enabled: boolean }[];
  const online = hosts.filter((host) => host.online && host.enabled);
  return (online.find((host) => host.label === "pdmux-e2e-host") ?? online[0])?.id ?? null;
}

interface Slab {
  slab: boolean;
  /** Relative luminance of the first head's and the grid's backgrounds, 0 (black) to 1. */
  headLuminance: number;
  heads: number[];
  /** The widest space between two neighbouring cells. */
  gap: number;
  pageTheme: string;
}

async function slab(page: Page): Promise<Slab> {
  return page.evaluate(() => {
    const grid = document.querySelector<HTMLElement>("[data-pdmux-grid]")!;
    // Paint the colour on a canvas to read it as sRGB, whatever colour space the style used.
    const luminance = (colour: string): number => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const heads = [...grid.querySelectorAll<HTMLElement>(".pdmux-pane > .pdmux-pane-head")];
    const boxes = [...grid.querySelectorAll("[data-pdmux-cell]")].map((cell) => cell.getBoundingClientRect());
    let gap = 0;
    for (const a of boxes) {
      for (const b of boxes) {
        if (Math.abs(a.top - b.top) < 1 && b.left > a.right - 1) gap = Math.max(gap, Math.min(...boxes.filter((c) => Math.abs(c.top - a.top) < 1 && c.left > a.right - 1).map((c) => c.left)) - a.right);
        if (Math.abs(a.left - b.left) < 1 && b.top > a.bottom - 1) gap = Math.max(gap, Math.min(...boxes.filter((c) => Math.abs(c.left - a.left) < 1 && c.top > a.bottom - 1).map((c) => c.top)) - a.bottom);
      }
    }
    return {
      slab: grid.hasAttribute("data-pdmux-slab"),
      headLuminance: heads[0] ? luminance(getComputedStyle(heads[0]).backgroundColor) : 1,
      heads: heads.map((head) => head.getBoundingClientRect().height),
      gap,
      pageTheme: document.documentElement.className,
    };
  });
}

test.describe("[TC-PDUI-264] the terminals are one dark slab with 28px heads", () => {
  /**
   * Measured before (2026-12-12, 1440×900, four cells, list closed): 8px between cards, a 1px
   * border and 8px corners on each, a 30px head, and the cards were white in the light theme.
   */
  test("in the light theme the cells sit 1px apart, dark, under 28px heads", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockAppearance(page, { theme: "light", locale: "en" });
    await page.addInitScript(() => localStorage.setItem("mode-watcher-mode", "light"));
    const hostId = await onlineHostId(request);
    test.skip(!hostId, "no online host to attach to");
    await openGrid(page, request, { slots: [{ id: "slab-1", hostId, kind: "attach", backend: "tmux", session: workerSession() }], focusId: "slab-1" });
    await expect(page.locator(".pdmux-pane:not(.pdmux-pane-empty) > .pdmux-pane-head")).toHaveCount(1);
    const probe = await slab(page);
    await page.screenshot({ path: test.info().outputPath("1440-slab-light.png") });
    expect(probe.pageTheme).toContain("light");
    expect(probe.slab).toBe(true);
    // The focused head is the terminal's ink mixed in at 25% (luminance about 0.08 on the default
    // theme); a head that followed the light page would be near 0.9.
    expect(probe.headLuminance, "a head is dark on a light page").toBeLessThan(0.12);
    for (const height of probe.heads) expect(height).toBe(28);
    expect(probe.gap, "space between the cells").toBeLessThanOrEqual(1);
    // The slab runs to the region's edges: the first cell starts at the toolbar's bottom.
    const toolbar = await page.getByTestId("terminal-toolbar").boundingBox();
    const first = await page.locator("[data-pdmux-grid] [data-pdmux-cell]").first().boundingBox();
    expect(Math.abs(first!.y - (toolbar!.y + toolbar!.height))).toBeLessThanOrEqual(1);
  });

  test("in a 280px pane nothing in the head overlaps or runs past it", async ({ page, request }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await mockAppearance(page, { theme: "light", locale: "ko" });
    const hostId = await onlineHostId(request);
    test.skip(!hostId, "no online host to attach to");
    await writeLayout(request, {
      name: saved?.name ?? "default",
      isDefault: true,
      payload: { ...(saved?.payload ?? {}), mode: "split9", page: 0, slots: [{ id: "slab-1", hostId, kind: "attach", backend: "tmux", session: workerSession() }], focusId: "slab-1", zoomId: null, sidebarOpen: false, dockOpen: false, filesOpen: false },
    });
    await ready(page, "/terminals");
    const head = page.locator(".pdmux-pane:not(.pdmux-pane-empty) > .pdmux-pane-head").first();
    await expect(head).toBeVisible();
    await head.screenshot({ path: test.info().outputPath("head-280.png") });
    const probe = await head.evaluate((element) => {
      const box = element.getBoundingClientRect();
      // The leaves a person reads or presses: the heading text runs and every control.
      const parts = [...element.querySelectorAll<HTMLElement>("button, [role='button'], .pdmux-pane-label, .pdmux-pane-badge, .pdmux-pane-state")]
        .filter((part) => !part.parentElement?.closest("button") && part.getClientRects().length > 0)
        .map((part) => {
          const rect = part.getBoundingClientRect();
          return { id: part.dataset.testid ?? part.getAttribute("aria-label") ?? part.className, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        })
        .filter((part) => part.right - part.left > 0);
      return { width: box.width, height: box.height, left: box.left, right: box.right, top: box.top, bottom: box.bottom, parts };
    });
    expect(probe.width).toBeLessThanOrEqual(300);
    expect(probe.height).toBe(28);
    expect(probe.parts.length).toBeGreaterThan(1);
    for (const part of probe.parts) {
      expect(part.left >= probe.left - 0.5 && part.right <= probe.right + 0.5, `${part.id} runs past the head`).toBe(true);
      expect(part.top >= probe.top - 0.5 && part.bottom <= probe.bottom + 0.5, `${part.id} is taller than the head`).toBe(true);
    }
    for (const [i, a] of probe.parts.entries()) {
      for (const b of probe.parts.slice(i + 1)) {
        const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        expect(overlap, `${a.id} overlaps ${b.id}`).toBeLessThanOrEqual(0.5);
      }
    }
    // The name keeps priority: the host gives way first, then the state's words; the name shows
    // at least eight characters or all of it. Measured before (2026-12-12): 「p…」.
    const name = await head.locator(".pdmux-pane-target").evaluate((element) => ({
      text: element.textContent ?? "",
      shown: element.clientWidth,
      full: element.scrollWidth,
    }));
    const visible = name.full <= name.shown + 1 ? name.text.length : Math.floor((name.shown / name.full) * name.text.length);
    expect(visible, `only ${visible} characters of ${name.text} show`).toBeGreaterThanOrEqual(Math.min(8, name.text.length));
    await expect(head.locator(".pdmux-pane-host")).toBeHidden();
  });
});

/** Two live panes side by side, the first focused; returns their locators. */
async function twoPanes(page: Page, request: APIRequestContext): Promise<{ focused: Locator; other: Locator } | null> {
  const hostId = await onlineHostId(request);
  if (!hostId) return null;
  const slot = (id: string) => ({ id, hostId, kind: "attach", backend: "tmux", session: workerSession() });
  await openGrid(page, request, { slots: [slot("head-1"), slot("head-2")], focusId: "head-1" });
  const focused = page.locator("[data-pdmux-pane='head-1']");
  const other = page.locator("[data-pdmux-pane='head-2']");
  await expect(focused).toBeVisible();
  await expect(other).toBeVisible();
  return { focused, other };
}

test.describe("[TC-PDUI-265] a pane head reads number, kind, session, host", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the session's name leads at 500 in the foreground; the host follows muted; no #", async ({ page, request }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    const panes = await twoPanes(page, request);
    test.skip(!panes, "no online host to attach to");
    const head = panes!.other.locator(".pdmux-pane-head");
    const probe = await head.evaluate((element) => {
      const box = (selector: string) => element.querySelector(selector)?.getBoundingClientRect().left ?? -1;
      const style = (selector: string) => getComputedStyle(element.querySelector(selector)!);
      return {
        number: element.querySelector("[data-pdmux-pane-number]")?.textContent?.trim(),
        label: element.querySelector(".pdmux-pane-label")?.textContent ?? "",
        x: [box("[data-pdmux-pane-number]"), box(".pdmux-pane-title-icon"), box(".pdmux-pane-target"), box(".pdmux-pane-host")],
        nameWeight: style(".pdmux-pane-target").fontWeight,
        nameColour: style(".pdmux-pane-target").color,
        hostColour: style(".pdmux-pane-host").color,
        headColour: getComputedStyle(element).color,
      };
    });
    expect(probe.number).toBe("2");
    expect(probe.label).not.toContain("#");
    for (let i = 1; i < probe.x.length; i += 1) expect(probe.x[i], `part ${i} is out of order`).toBeGreaterThan(probe.x[i - 1]!);
    expect(probe.nameWeight).toBe("500");
    expect(probe.nameColour, "the name is not the head's foreground").toBe(probe.headColour);
    expect(probe.hostColour, "the host is as loud as the name").not.toBe(probe.nameColour);
    // No "input target" mark: the focused head's tone says it.
    await expect(page.locator("[data-pdmux-pane-state='focused']")).toHaveCount(0);
  });
});

test.describe("[TC-PDUI-266] a pane's actions show on hover, keyboard focus or in the focused pane", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("output, zoom and the menu; everything else is in the menu", async ({ page, request }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    const panes = await twoPanes(page, request);
    test.skip(!panes, "no online host to attach to");
    const { focused, other } = panes!;
    await page.mouse.move(0, 0);
    await expect(focused.locator("[data-pdmux-history]")).toBeVisible();
    await expect(other.locator("[data-testid='pane-actions']"), "an idle pane draws its buttons").toBeHidden();
    await other.locator(".pdmux-pane-head").hover();
    const shown = await other.locator("[data-testid='pane-actions'] button").evaluateAll((buttons) =>
      buttons.filter((button) => button.getClientRects().length > 0).map((button) => Object.keys((button as HTMLElement).dataset).find((key) => key.startsWith("pdmux") && !key.startsWith("pdmuxYields")) ?? ""),
    );
    expect(shown).toEqual(["pdmuxHistory", "pdmuxZoom", "pdmuxPaneMore"]);
    await other.locator("[data-pdmux-pane-more]").click();
    const menu = page.getByTestId("pane-actions-menu");
    await expect(menu.locator("[data-pdmux-retarget]")).toBeVisible();
    await expect(menu.locator("[data-pdmux-scrollback]")).toBeVisible();
    // The menu it opened keeps them drawn.
    await menu.hover();
    await expect(other.locator("[data-pdmux-pane-more]")).toBeVisible();
    await page.keyboard.press("Escape");
  });
});

test.describe("[TC-PDUI-267] the head is a bar in the terminal's own colours, one step off the terminal", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the head is the terminal's ink mixed into its surface, the focused head a further step, the rule from the same ink", async ({ page, request }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    await page.addInitScript(() => localStorage.setItem("mode-watcher-mode", "light"));
    const panes = await twoPanes(page, request);
    test.skip(!panes, "no online host to attach to");
    const colours = async (): Promise<{ head: string; focusedHead: string; body: string; rule: string; dark: boolean }> =>
      page.evaluate(() => {
        const grid = document.querySelector<HTMLElement>("[data-pdmux-grid]")!;
        const bg = (element: Element | null) => (element ? getComputedStyle(element).backgroundColor : "");
        return {
          head: bg(document.querySelector("[data-pdmux-pane='head-2'] > .pdmux-pane-head")),
          focusedHead: bg(document.querySelector("[data-pdmux-pane='head-1'] > .pdmux-pane-head")),
          body: bg(document.querySelector("[data-pdmux-pane='head-2'] .xterm-viewport")),
          rule: bg(grid),
          dark: grid.classList.contains("dark"),
        };
      });
    await expect(panes!.other.locator(".xterm-viewport")).toHaveCount(1);
    const dark = await colours();
    // Measured before (2026-12-12): the body #2b2b2b under a #09090b head. Since 2026-12-13 an
    // unfocused head is 14% ink over the surface, so it is NOT the terminal's own colour (it was, and
    // three of four heads in a 2x2 grid could not be told from the terminal above them);
    // `[TC-PDUI-275]` measures the contrast ratios on every built-in theme.
    expect(dark.head, "the head is a bar, not the terminal's own colour").not.toBe(dark.body);
    expect(dark.focusedHead).not.toBe(dark.head);
    expect(dark.rule).not.toBe(dark.head);
    expect(dark.dark).toBe(true);

    // The light terminal theme turns the whole slab light, controls included.
    const user = (await (await request.get("/api/auth/get-session")).json()) as { user: { id: string } };
    await page.evaluate((id) => {
      const key = `pdmux:terminal-preferences:${id}`;
      const saved = JSON.parse(localStorage.getItem(key) ?? "null") ?? {};
      localStorage.setItem(key, JSON.stringify({ fontFamily: "monospace", fontSize: 13, lineHeight: 1, cursorStyle: "auto", cursorBlink: true, ...saved, theme: "light" }));
    }, user.user.id);
    try {
      await page.reload();
      await expect(panes!.other.locator(".xterm-viewport")).toHaveCount(1);
      await expect.poll(async () => (await colours()).dark).toBe(false);
      const light = await colours();
      expect(light.head).not.toBe(light.body);
      expect(light.head).not.toBe(dark.head);
    } finally {
      await page.evaluate((id) => localStorage.removeItem(`pdmux:terminal-preferences:${id}`), user.user.id);
    }
  });
});

test.describe("[TC-PDUI-268] an unfocused head keeps its padding, and an empty cell wears the number chip", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the last thing in a head ends 8px from the pane's edge, unclipped; an empty head says 3, not #3", async ({ page, request }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    const panes = await twoPanes(page, request);
    test.skip(!panes, "no online host to attach to");
    await page.mouse.move(2, 450);
    const head = panes!.other.locator(".pdmux-pane-head");
    await head.screenshot({ path: test.info().outputPath("unfocused-head.png") });
    const probe = await head.evaluate((element) => {
      const visible = [...element.querySelectorAll<HTMLElement>("*")].filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden" && (node.childElementCount === 0 || node.matches("svg"));
      });
      const right = Math.max(...visible.map((node) => node.getBoundingClientRect().right));
      const clipped = visible.filter((node) => node.scrollWidth > node.clientWidth + 0.5 && !node.matches("svg, svg *")).map((node) => node.className.toString());
      return { gap: Math.round(element.getBoundingClientRect().right - right), clipped };
    });
    // Measured before (2026-12 review): the state words ended 2px from the edge.
    expect(probe.gap, "the head's last item is against the pane's edge").toBeGreaterThanOrEqual(6);
    expect(probe.clipped).toEqual([]);

    const empty = page.locator("[data-pdmux-grid] .pdmux-pane-empty").first();
    await expect(empty).toBeVisible();
    await expect(empty.locator("[data-pdmux-pane-number]")).toHaveText("3");
    expect(await empty.locator(".pdmux-pane-label").textContent()).not.toContain("#");
  });
});
