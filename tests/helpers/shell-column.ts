import { expect, type Page } from "@playwright/test";
import { mockHost, mockMetricHistory, type MockHost } from "./fleet";
export { mockAppearance } from "./appearance";

/**
 * The account menu on both screens (`pdmux-shell-column.*.spec.ts`): three mocked hosts with
 * sessions, so the screens behind the menu have something to draw. Nothing real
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
      foot: [...document.querySelectorAll("[data-testid='phone-home-head'] button, [data-testid='shell-rail-foot'] button, [data-testid='shell-rail-foot'] a")].map((el) => el.getAttribute("aria-label") ?? ""),
    };
  });
}

/** The words TC-PDWEB-070 reads, per language. */
export const MENU_COPY = {
  en: { head: ["Language", "Account menu"], rail: ["Language", "Settings", "Account menu"], themes: ["Light", "Dark", "System"], column: ["Settings", "Manage sessions", "Workflows"] },
  ko: { head: ["언어", "계정 메뉴"], rail: ["언어", "설정", "계정 메뉴"], themes: ["라이트", "다크", "시스템"], column: ["설정", "세션 관리", "워크플로"] },
} as const;

/**
 * TC-PDWEB-070's claims about the account menu, the same on both screens: no navigation in it (no
 * Sessions/Workflows), the theme is a three-way choice in it, every label starts at one x, it says
 * who is signed in, and it is readable. From the rail's avatar it holds no Settings (the gear is
 * beside it); from the phone home's avatar (`place: "head"`) it does, since a phone has no rail.
 */
export function expectMenu(probe: MenuProbe, itemMin: number, copy: (typeof MENU_COPY)[keyof typeof MENU_COPY], place: "head" | "rail"): void {
  expect(probe.inside, "the account menu leaves the window").toBe(true);
  if (place === "rail") expect(probe.foot, "the rail's foot holds the language, the settings and the account menu").toEqual([...copy.rail]);
  // The approvals inbox comes first in the header when workflows are on.
  else expect(probe.foot.slice(-2), "the header ends with the language and the account menu").toEqual([...copy.head]);
  const texts = probe.items.map((item) => item.text);
  expect(texts.slice(0, 3)).toEqual([...copy.themes]);
  expect(probe.items.slice(0, 3).every((item) => item.role === "menuitemradio"), "the theme is not a radio group").toBe(true);
  expect(probe.items.filter((item) => item.checked), "one theme is chosen").toHaveLength(1);
  const [settings, ...places] = copy.column;
  for (const repeated of places) expect(texts, `the menu repeats the column's "${repeated}"`).not.toContain(repeated);
  if (place === "rail") expect(texts, "the menu repeats the rail's gear").not.toContain(settings);
  else expect(texts, "a phone has no rail: the menu must hold the settings").toContain(settings);
  const identity = probe.labels.filter((label) => label.text.includes("@"));
  expect(identity, "the avatar's menu does not say who is signed in").toHaveLength(1);
  const lefts = new Set(probe.items.map((item) => Math.round(item.textLeft)));
  expect(lefts.size, "the menu's labels start at more than one x").toBe(1);
  for (const item of probe.items) {
    // Rounded: a 44px row can lay out as 43.99998.
    expect(Math.round(item.height), `"${item.text}" is shorter than its target`).toBeGreaterThanOrEqual(itemMin);
    expect(item.ratio, `"${item.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
  }
  for (const label of probe.labels) expect(label.ratio, `"${label.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
}

