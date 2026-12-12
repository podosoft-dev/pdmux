import { expect, type Locator, type Page } from "@playwright/test";
import { mockHost, mockMetricHistory, type MockHost } from "./fleet";
export { mockAppearance } from "./appearance";

/**
 * The host column on both screens (`pdmux-shell-column.*.spec.ts`): three mocked hosts with
 * sessions, so the menu, the list and the host panel all have something to draw. Nothing real
 * is asked to start; the browser sees the mock and the server keeps the account's own fleet.
 */
const now = (): number => Math.floor(Date.now() / 1000);
const session = (name: string, n: number): Record<string, unknown> => ({
  name,
  backend: "native",
  sessionId: `00000000-0000-4000-8000-${String(700 + n).padStart(12, "0")}`,
  attached: 0,
  windows: 1,
});
const resource = (cpuPct: number): MockHost => ({
  cpuPct, memPct: 40, swapPct: 13, diskPct: 66,
  memUsedBytes: null, memTotalBytes: null, diskUsedBytes: null, diskTotalBytes: null,
  swapUsedBytes: null, swapTotalBytes: null, load1: null, uptimeSec: null,
});
export const COLUMN_FLEET: MockHost[] = [
  mockHost("column-build", {
    sortOrder: 0,
    resource: resource(13),
    sessions: [session("claude-main", 1), session("shell", 2)],
    usage: [
      { provider: "claude", processes: 1, ts: now(), windows: [{ key: "weekly", usedPct: 70, remainingPct: 30, resetsAt: now() + 7 * 86_400 }] },
      { provider: "codex", processes: 1, ts: now(), windows: [{ key: "weekly", usedPct: 92, remainingPct: 8, resetsAt: now() + 7 * 86_400 }] },
    ],
  }),
  mockHost("column-web", { sortOrder: 1, resource: resource(21), sessions: [session("build", 3)] }),
  mockHost("column-docs", { sortOrder: 2, resource: resource(7), sessions: [session("deploy-watch", 4)] }),
];

export async function mockColumnFleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: COLUMN_FLEET }) : route.fallback()));
  await mockMetricHistory(page);
}


/**
 * Every host row unfolded and the first one shown in the panel. A click on a row both folds it
 * and picks it, so a row already unfolded takes two.
 */
export async function showFirstHost(page: Page, touch: boolean): Promise<void> {
  const press = async (selector: string, index: number): Promise<void> => {
    const target = page.locator(selector).nth(index);
    await target.scrollIntoViewIfNeeded();
    await (touch ? target.tap() : target.click());
  };
  const rows = page.locator("[data-pdmux-host]");
  await expect(rows).toHaveCount(COLUMN_FLEET.length);
  for (let index = COLUMN_FLEET.length - 1; index >= 0; index--) {
    if ((await rows.nth(index).getAttribute("data-pdmux-collapsed")) === "true") await press("[data-pdmux-item='host']", index);
  }
  for (let attempt = 0; attempt < 2 && (await rows.first().getAttribute("data-pdmux-selected")) !== "true"; attempt++) {
    await press("[data-pdmux-item='host']", 0);
    await press("[data-pdmux-item='host']", 0);
  }
  await expect(rows.first()).toHaveAttribute("data-pdmux-selected", "true");
  await expect(rows.first()).toHaveAttribute("data-pdmux-collapsed", "false");
}

/** Unfold or fold the host panel through its own header, as a person would. */
export async function setPanel(page: Page, open: boolean, touch: boolean): Promise<void> {
  const head = page.getByTestId("shell-host-panel-head");
  if ((await head.getAttribute("aria-expanded")) !== String(open)) await (touch ? head.tap() : head.click());
  await expect(head).toHaveAttribute("aria-expanded", String(open));
  // Reaching the rows scrolled the list; measure it as it opens, from the top.
  await page.locator("[data-pdmux-sidebar] [data-sidebar='content']").evaluate((content) => content.scrollTo({ top: 0 }));
  // The section is capped and shrinks; let the transition and the list's measurement settle.
  await page.waitForTimeout(300);
}

export interface Box { left: number; top: number; right: number; bottom: number; width: number; height: number }
export interface ColumnProbe {
  /** The scrolling region, and the band of it that is not under the tab bar. */
  content: Box;
  nav: { label: string; box: Box; shownPct: number; cut: boolean }[];
  /** Distinct left edges of the menu's entries: how many columns it is drawn in. */
  navColumns: number;
  firstHost: { box: Box; shownPct: number; hit: boolean } | null;
  panel: Box | null;
  panelHead: Box | null;
  foot: Box | null;
  tabsTop: number;
}

export async function probeColumn(page: Page): Promise<ColumnProbe> {
  return page.evaluate(() => {
    const box = (el: Element): Box => {
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    };
    const content = document.querySelector("[data-pdmux-sidebar] [data-sidebar='content']")!;
    const view = content.getBoundingClientRect();
    const tabs = [...document.querySelectorAll("[data-testid^='shell-tab-']")].map((tab) => tab.getBoundingClientRect()).filter((b) => b.height > 0);
    const tabsTop = tabs.length ? Math.min(...tabs.map((b) => b.top)) : innerHeight;
    // How much of an element shows: inside the scrolling region and above the tab bar.
    const shown = (el: Element): number => {
      const b = el.getBoundingClientRect();
      const visible = Math.max(0, Math.min(b.bottom, view.bottom, tabsTop) - Math.max(b.top, view.top));
      return Math.round((100 * visible) / Math.max(1, b.height));
    };
    const nav = [...document.querySelectorAll("[data-pdmux-sidebar] [data-pdmux-item='nav']")].map((el) => {
      // The label, not the first span: the icon sits in a box of its own, with the count on it.
      const label = el.querySelector("[data-pdmux-nav-label]") ?? el.querySelector("span")!;
      return { label: label.textContent?.trim() ?? "", box: box(el), shownPct: shown(el), cut: label.scrollWidth > label.clientWidth };
    });
    const host = document.querySelector("[data-pdmux-sidebar] [data-pdmux-item='host']");
    const centre = host ? host.getBoundingClientRect() : null;
    const hit = centre ? document.elementFromPoint(centre.left + centre.width / 2, centre.top + centre.height / 2) : null;
    const q = (selector: string): Element | null => document.querySelector(selector);
    return {
      content: box(content),
      nav,
      navColumns: new Set(nav.map((entry) => Math.round(entry.box.left))).size,
      firstHost: host ? { box: box(host), shownPct: shown(host), hit: Boolean(hit && host.contains(hit)) } : null,
      panel: q("[data-testid='shell-host-panel']") ? box(q("[data-testid='shell-host-panel']")!) : null,
      panelHead: q("[data-testid='shell-host-panel-head']") ? box(q("[data-testid='shell-host-panel-head']")!) : null,
      foot: q("[data-pdmux-sidebar-foot]") ? box(q("[data-pdmux-sidebar-foot]")!) : null,
      tabsTop,
    };
  });
}

/**
 * TC-PDWEB-069's claims, the same on both screens: the menu is a grid of whole entries, the first
 * host row is whole and is what a press at its centre reaches, and the host panel, open or folded,
 * starts below it.
 */
/** `columns` 0: no menu at all — a phone, whose tab bar holds the places (2026-12 redesign). */
export function expectColumn(probe: ColumnProbe, columns: 0 | 1 | 2): void {
  if (columns === 0) {
    expect(probe.nav.map((entry) => entry.label), "a phone's host column still draws the menu").toEqual([]);
  } else {
    for (const entry of probe.nav) {
      expect(entry.shownPct, `the menu entry "${entry.label}" is clipped`).toBe(100);
      expect(entry.cut, `the menu entry "${entry.label}" is cut short`).toBe(false);
    }
    expect(probe.navColumns, "the menu is not drawn in the expected number of columns").toBe(columns);
    // A grid: entries in one row share a top, entries in one column a left edge.
    const tops = new Set(probe.nav.map((entry) => Math.round(entry.box.top)));
    expect(tops.size, "the menu's rows").toBe(Math.ceil(probe.nav.length / columns));
  }

  const host = probe.firstHost;
  expect(host, "no host row").not.toBeNull();
  expect(host!.shownPct, "the first host row is not whole on screen").toBe(100);
  expect(host!.hit, "something covers the first host row").toBe(true);
  if (probe.panel) {
    expect(host!.box.bottom, "the host panel starts above the end of the first host row").toBeLessThanOrEqual(probe.panel.top + 0.5);
    expect(probe.panelHead!.height, "the host panel lost its header").toBeGreaterThanOrEqual(31);
  }
  expect(probe.foot!.bottom, "the footer is under the tab bar").toBeLessThanOrEqual(probe.tabsTop + 0.5);
}

export interface MenuProbe {
  menu: Box;
  inside: boolean;
  items: { text: string; role: string; height: number; textLeft: number; ratio: number; checked: boolean }[];
  labels: { text: string; ratio: number }[];
  /** The accessible names of the footer's controls. */
  foot: string[];
}

/** The open account menu: where it is, what it holds, and how readable it is (WCAG ratios). */
export async function probeMenu(page: Page): Promise<MenuProbe> {
  return page.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgba = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const luminance = (c: number[]): number =>
      c.slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const background = (el: Element): number[] => {
      for (let node: Element | null = el; node; node = node.parentElement) {
        const color = rgba(getComputedStyle(node).backgroundColor);
        if (color[3]! > 0) return color;
      }
      return [255, 255, 255, 255];
    };
    const ratio = (el: Element): number => {
      const [a, b] = [luminance(rgba(getComputedStyle(el).color)), luminance(background(el))].sort((x, y) => y - x) as [number, number];
      return Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
    };
    const textLeft = (el: Element): number => {
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect().left;
        }
      }
      return -1;
    };
    const menu = document.querySelector("[data-testid='shell-user-menu']")!;
    const b = menu.getBoundingClientRect();
    return {
      menu: { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height },
      inside: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
      items: [...menu.querySelectorAll("[role^='menuitem']")].map((el) => ({
        text: el.textContent?.trim() ?? "",
        role: el.getAttribute("role") ?? "",
        height: el.getBoundingClientRect().height,
        textLeft: textLeft(el),
        ratio: ratio(el),
        checked: el.getAttribute("aria-checked") === "true",
      })),
      labels: [...menu.querySelectorAll("[data-slot='dropdown-menu-label']")].map((el) => ({ text: el.textContent?.trim() ?? "", ratio: ratio(el) })),
      foot: [...document.querySelectorAll("[data-pdmux-sidebar-foot] button, [data-pdmux-sidebar-foot] a, [data-testid='shell-rail-foot'] button, [data-testid='shell-rail-foot'] a")].map((el) => el.getAttribute("aria-label") ?? ""),
    };
  });
}

/** The words TC-PDWEB-070 reads, per language. */
export const MENU_COPY = {
  en: { foot: ["Account menu", "Language"], rail: ["Language", "Settings", "Account menu"], themes: ["Light", "Dark", "System"], column: ["Settings", "Manage sessions", "Workflows"] },
  ko: { foot: ["계정 메뉴", "언어"], rail: ["언어", "설정", "계정 메뉴"], themes: ["라이트", "다크", "시스템"], column: ["설정", "세션 관리", "워크플로"] },
} as const;

/**
 * TC-PDWEB-070's claims about the account menu, the same on both screens: no navigation in it (no
 * Settings/Sessions/Workflows), the theme is a three-way choice in it, every label starts at one x,
 * and it is readable. From the phone's footer row it does not repeat the identity the row shows;
 * from the rail's avatar (`place: "rail"`) it carries that identity, since the avatar shows none.
 */
export function expectMenu(probe: MenuProbe, itemMin: number, copy: (typeof MENU_COPY)[keyof typeof MENU_COPY], place: "row" | "rail" = "row"): void {
  expect(probe.inside, "the account menu leaves the window").toBe(true);
  if (place === "rail") expect(probe.foot, "the rail's foot holds the language, the settings and the account menu").toEqual([...copy.rail]);
  else expect(probe.foot, "the footer holds the account menu and the language, nothing else").toEqual([...copy.foot]);
  const texts = probe.items.map((item) => item.text);
  expect(texts.slice(0, 3)).toEqual([...copy.themes]);
  expect(probe.items.slice(0, 3).every((item) => item.role === "menuitemradio"), "the theme is not a radio group").toBe(true);
  expect(probe.items.filter((item) => item.checked), "one theme is chosen").toHaveLength(1);
  for (const repeated of copy.column) expect(texts, `the menu repeats the column's "${repeated}"`).not.toContain(repeated);
  const identity = probe.labels.filter((label) => label.text.includes("@"));
  if (place === "rail") expect(identity, "the avatar's menu does not say who is signed in").toHaveLength(1);
  else expect(identity, "the menu repeats the footer's identity").toEqual([]);
  const lefts = new Set(probe.items.map((item) => Math.round(item.textLeft)));
  expect(lefts.size, "the menu's labels start at more than one x").toBe(1);
  for (const item of probe.items) {
    expect(item.height, `"${item.text}" is shorter than its target`).toBeGreaterThanOrEqual(itemMin);
    expect(item.ratio, `"${item.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
  }
  for (const label of probe.labels) expect(label.ratio, `"${label.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
}

/**
 * A region that ends mid-row says there is more below (`more-below.ts`): it fades while more is
 * hidden, and the fade goes once its end is scrolled into view.
 */
export async function expectMoreBelow(region: Locator, name: string): Promise<void> {
  const fade = (): Promise<{ more: boolean; mask: string }> =>
    region.evaluate((el) => {
      const style = getComputedStyle(el) as CSSStyleDeclaration & { webkitMaskImage?: string };
      return { more: el.scrollHeight - el.clientHeight - el.scrollTop > 1, mask: style.maskImage || style.webkitMaskImage || "none" };
    });
  const before = await fade();
  expect(before.more, `${name} is not clipped here, so its fade is unmeasured`).toBe(true);
  expect(before.mask, `${name} ends mid-row with nothing to say it scrolls`).toContain("linear-gradient");
  await region.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(async () => (await fade()).mask, { message: `${name} stays faded once its end is in view` }).toBe("none");
}
