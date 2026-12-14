import type { APIRequestContext, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { mockHost } from "./fleet";
import { ready } from "./pdmux-hydration";

/**
 * The counts that ask the person to act (TC-PDWEB-068), and how to measure that they are one
 * badge: the attention hue, readable in both themes, a circle for one digit.
 */

const now = (): number => Math.floor(Date.now() / 1000);

/**
 * Opens the approvals inbox where it lives: the terminals page's toolbar, and on a phone home's header.
 * ⚠ NOT `/workflows`: that page has no inbox, and a spec that looks for it there waits out its timeout.
 */
export async function openApprovalInbox(page: Page, width: number): Promise<void> {
  const phone = width < 600;
  await ready(page, phone ? "/" : "/terminals");
  const inbox = phone ? page.getByTestId("phone-home-head").getByTestId("workflow-inbox") : page.getByTestId("workflow-inbox");
  await expect(inbox).toBeVisible();
  await inbox.click();
  await expect(page.getByTestId("workflow-inbox-panel")).toBeVisible();
}

/** A host with one session waiting for an answer: the host row's count and a line on the card. */
// Both on the newest agent: an update on offer also needs a person, and would add to every count.
export const WAITING = mockHost("attn-build", {
  sortOrder: 0,
  agentVersion: "1.5.0",
  agentVersionState: "current",
  sessions: [{ name: "attn-waiting", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000d1", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: now() - 600 } }],
});
export const QUIET = mockHost("attn-web", { sortOrder: 1, agentVersion: "1.5.0", agentVersionState: "current" });

function approvals(count: number): unknown[] {
  const at = new Date().toISOString();
  return Array.from({ length: count }, (_, i) => ({
    stepId: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`,
    runId: `00000000-0000-4000-8000-${String(5000 + i).padStart(12, "0")}`,
    workflowId: "00000000-0000-4000-8000-000000000300",
    workflowName: `Attention ${i + 1}`,
    nodeId: "ask",
    kind: "step",
    title: `Deploy ${i + 1}?`,
    message: "",
    options: [{ id: "ok", label: "OK" }],
    ownerName: "e2e",
    createdAt: at,
    deadlineAt: null,
  }));
}

/** The inbox and its counts exist only with workflows on; returns what puts the flag back. */
export async function workflowsOn(request: APIRequestContext): Promise<() => Promise<void>> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const was = capabilities.appFlags?.workflowsEnabled ?? false;
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
  return async () => {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: was } })).ok()).toBe(true);
  };
}

/** `count` mocked approvals waiting: the inbox and the Workflows entry read this list. */
export async function mockApprovals(page: Page, count: number): Promise<void> {
  const list = approvals(count);
  await page.route("**/api/workflows/approvals", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { approvals: list } }) : route.fallback()));
}

/** Mocked hosts and approvals: nothing real waits, and nothing the page does is saved to them. */
export async function mockAttention(page: Page, count: number, theme: "light" | "dark"): Promise<void> {
  await page.addInitScript((mode) => localStorage.setItem("mode-watcher-mode", mode), theme);
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [WAITING, QUIET] }) : route.fallback()));
  await mockApprovals(page, count);
}

/**
 * Where each count is drawn. The selectors are older than the shared badge, so the same
 * measurement reads the old markup too: the painted element is found by its background.
 */
export const SURFACES = {
  nav: "[data-testid='shell-nav-count']",
  host: "[data-pdmux-needs]",
  inbox: "[data-testid='workflow-inbox-count']",
  // Home's "waiting for you" count (2026-12 redesign; the dashboard table and its pill are gone).
  card: "[data-testid='overview-needs-count']",
} as const;

export interface Paint {
  bg: string;
  fg: string;
  primary: string;
  ratio: number;
  width: number;
  height: number;
  fontSize: number;
  fontWeight: number;
  numeric: string;
  figure: string;
}

/** The rendered colours as sRGB (Tailwind's are oklch), the WCAG ratio, the box and the type. */
export async function paintOf(page: Page, selector: string): Promise<Paint | null> {
  return page.evaluate((target) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgb = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
    };
    const luminance = (c: number[]): number =>
      c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const root = [...document.querySelectorAll(target)].find((el) => el.getBoundingClientRect().width > 0);
    if (!root) return null;
    const clear = (el: Element): boolean => ["rgba(0, 0, 0, 0)", "transparent"].includes(getComputedStyle(el).backgroundColor);
    const painted = [root, ...root.querySelectorAll("*")].find((el) => !clear(el)) ?? root;
    // The figure is the first visible text; a screen reader's words are not drawn.
    const walker = document.createTreeWalker(painted, NodeFilter.SHOW_TEXT);
    let figure: Text | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.trim() && !node.parentElement?.closest(".sr-only")) {
        figure = node as Text;
        break;
      }
    }
    const text = getComputedStyle(figure?.parentElement ?? painted);
    const probe = document.createElement("span");
    probe.style.background = "var(--primary)";
    document.body.append(probe);
    const primary = rgb(getComputedStyle(probe).backgroundColor);
    probe.remove();
    const bg = rgb(getComputedStyle(painted).backgroundColor);
    const fg = rgb(text.color);
    const [light, dark] = [luminance(bg), luminance(fg)].sort((a, b) => b - a) as [number, number];
    const box = painted.getBoundingClientRect();
    return {
      bg: bg.join(","),
      fg: fg.join(","),
      primary: primary.join(","),
      ratio: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100,
      width: box.width,
      height: box.height,
      fontSize: parseFloat(text.fontSize),
      fontWeight: Number(text.fontWeight),
      numeric: text.fontVariantNumeric,
      figure: figure?.textContent?.trim() ?? "",
    };
  }, selector);
}

/**
 * How tall each count is drawn. 20px in a row of its own; the menu's sits on its entry's icon
 * (2026-12-10, so a "99+" never decides the menu's columns), at the 16px least.
 */
export const HEIGHT: Record<keyof typeof SURFACES, number> = { nav: 16, host: 20, inbox: 20, card: 20 };

/** One badge: the attention hue (not the primary colour), at least 4.5:1, 11 to 12px semibold figures. */
export function expectAttention(name: string, paint: Paint | null, height = 20): Paint {
  expect(paint, `${name} is not drawn`).not.toBeNull();
  const p = paint!;
  expect(p.bg, `${name} wears the primary colour, which reads as a label`).not.toBe(p.primary);
  expect(p.ratio, `${name}: ${p.fg} on ${p.bg}`).toBeGreaterThanOrEqual(4.5);
  expect(p.height, `${name}'s height`).toBeCloseTo(height, 0);
  expect(p.fontSize, `${name}'s type size`).toBeGreaterThanOrEqual(11);
  expect(p.fontSize, `${name}'s type size`).toBeLessThanOrEqual(12);
  expect(p.fontWeight, `${name}'s weight`).toBeGreaterThanOrEqual(600);
  expect(p.numeric, `${name}'s figures`).toContain("tabular-nums");
  return p;
}

/** One digit is a circle; more make a pill. */
export function expectShape(name: string, p: Paint): void {
  if (p.figure.length === 1) expect(Math.abs(p.width - p.height), `${name} is ${p.width}x${p.height}, not a circle`).toBeLessThanOrEqual(0.5);
  else expect(p.width, `${name} is not a pill`).toBeGreaterThan(p.height);
}
