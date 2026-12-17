import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openSettings } from "../helpers/shell";

/**
 * Touch targets on a phone (2026-12-14). DESIGN.md "Touch": with a finger as the main pointer,
 * everything pressable is at least 44px each way in every layout. The visible shape may be smaller
 * when the pressable area is 44px (a switch, a dialog's close), so these specs measure the area a
 * press lands on, not the drawn box: from the control's centre outwards, 1px at a time, while
 * `elementFromPoint` still lands on it (or on the label that wraps it).
 *
 * Measured before (390x844, touch, the e2e stack): the edit panel's fields 32px, the import dialog's
 * buttons 32px and its close 28px, the workflow list's search 32px, tabs 40px and switch 32x18, the
 * node panel's fields 32px and its "add" buttons 28px, the host page's buttons 28 to 32px, the
 * settings' fields 32px and switches 32x18.
 *
 * NOT ASSERTED, and why: PodoKit's managed DataTable head (26px), pagination (32px), page header's
 * back link (32px) and account page, which PodoKit sizes (reported 2026-12-14); the canvas's edge
 * buttons, which scale with its zoom; Svelte Flow's handles and attribution. The node panel's help
 * button reached 8px into the field below it (hit 44x36) until its row grew on touch.
 *
 * The workflow editor's tabs are drawn 34px (the canvas starts by 80px, `[TC-PDFLOW-043]`) and are
 * pressed in 44px that reach down into the canvas's top margin, never up into the header's back,
 * save and more: `[TC-PDFLOW-070]` measures both, and that no two areas cross.
 * Engine: this project's Chromium with Pixel 7's touch and coarse pointer.
 */

const TOUCH_TARGET_MIN = 43.5;
/** Pressable things; the managed table head and pagination are left to PodoKit (see above). */
const PRESSABLE = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=switch], [role=checkbox], [role=combobox]";
const MANAGED = "th[data-slot='table-head'], [data-slot='pagination']";
/** The managed page header's back link (its first row's link); the page's own actions in that header are measured. */
const MANAGED_CONTROL = "[data-slot='page-header'] > div > a[href]";

/** Every pressable in `scope` whose pressable area is under 44px either way, as `name WxH (hit WxH)`. */
async function smallTargets(scope: Locator): Promise<string[]> {
  return scope.evaluate(
    (root, { pressable, managed, managedControl, min }) => {
      const out: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>(pressable)) {
        const box = el.getBoundingClientRect();
        if (box.width <= 2 || box.height <= 2 || el.getClientRects().length === 0) continue;
        if (el.closest(managed) || el.matches(managedControl) || el.closest("[aria-hidden=true], [inert]")) continue;
        // A link inside running text is read, not aimed at.
        if (el.tagName === "A" && getComputedStyle(el).display === "inline" && (el.parentElement?.textContent ?? "").trim().length > (el.textContent ?? "").trim().length + 4) continue;
        // A wrapping label is pressed with its control.
        const target = el.closest("label") ?? el;
        const name = (el.getAttribute("aria-label") ?? el.getAttribute("data-testid") ?? el.textContent ?? el.tagName).replace(/\s+/g, " ").trim().slice(0, 40);
        el.scrollIntoView({ block: "center", inline: "center" });
        const b = el.getBoundingClientRect();
        const cx = b.left + b.width / 2;
        const cy = b.top + b.height / 2;
        // A disabled shadcn button takes no pointer events: lend it them while measuring.
        const lent = getComputedStyle(el).pointerEvents === "none";
        if (lent) el.style.pointerEvents = "auto";
        const lands = (x: number, y: number): boolean => {
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
          const hit = document.elementFromPoint(x, y);
          return hit !== null && (hit === target || target.contains(hit));
        };
        const reach = (dx: number, dy: number): number => {
          let n = 0;
          while (n < 60 && lands(cx + dx * (n + 1), cy + dy * (n + 1))) n += 1;
          return n;
        };
        const width = lands(cx, cy) ? reach(-1, 0) + reach(1, 0) + 1 : 0;
        const height = lands(cx, cy) ? reach(0, -1) + reach(0, 1) + 1 : 0;
        if (lent) el.style.pointerEvents = "";
        if (width < min || height < min) out.push(`${name} ${Math.round(b.width)}x${Math.round(b.height)} (hit ${width}x${height})`);
      }
      return out;
    },
    { pressable: PRESSABLE, managed: MANAGED, managedControl: MANAGED_CONTROL, min: TOUCH_TARGET_MIN },
  );
}

/** How many pressables `scope` holds, so a spec cannot pass on an empty screen. */
async function pressableCount(scope: Locator): Promise<number> {
  return scope.evaluate((root, { pressable, managed }) => [...root.querySelectorAll<HTMLElement>(pressable)].filter((el) => el.getClientRects().length > 0 && !el.closest(managed)).length, { pressable: PRESSABLE, managed: MANAGED });
}

interface HostRow { id: string; label: string; online: boolean; enabled: boolean }

async function firstHost(request: APIRequestContext): Promise<HostRow> {
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  const host = hosts.find((row) => row.online && row.enabled) ?? hosts.find((row) => row.enabled) ?? hosts[0];
  test.skip(!host, "no host to open");
  return host!;
}

/** A small workflow of this test's own: a manual trigger, an approval with two answers, a delay. */
async function withWorkflow(request: APIRequestContext, run: (id: string) => Promise<void>): Promise<void> {
  const definition = {
    schema: "pdmux.workflow/v1",
    name: `touch-${test.info().parallelIndex}-${Date.now().toString(36)}`,
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "ask", type: "approval", config: { title: "Ship the build?", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
      { id: "wait", type: "delay", config: { ms: 1000 }, position: { x: 0, y: 220 } },
    ],
    edges: [
      { id: "e1", from: "start", to: "ask", when: "success" },
      { id: "e2", from: "ask", to: "wait", when: "ship" },
    ],
  };
  const created = await request.post("/api/workflows", { data: { definition } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await run(id);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
}

async function expectFingertips(page: Page, scope: Locator, label: string, atLeast: number): Promise<void> {
  await expect(scope).toBeVisible();
  // A tab may load its form after it opens.
  await expect.poll(() => pressableCount(scope), { message: `${label}: its controls` }).toBeGreaterThanOrEqual(atLeast);
  const small = await smallTargets(scope);
  await page.screenshot({ path: test.info().outputPath(`${label.replace(/\W+/g, "-")}.png`) });
  expect(small, `${label}: under 44px on touch`).toEqual([]);
}

interface EditorTabs { drawn: string[]; small: string[]; overlaps: string[]; measured: number }

/**
 * The editor's tabs and the controls around them: a tab's drawn height, every one's pressable area
 * (walked from its centre), and where two of those areas cross. An area is the border box, grown by
 * an `::after` that reaches past it.
 */
async function editorTabs(page: Page): Promise<EditorTabs> {
  return page.evaluate((min) => {
    const near = ["workflow-back", "workflow-save", "workflow-more", "workflow-add-node", "workflow-tidy", "workflow-problems"];
    const shown = (el: HTMLElement | null): el is HTMLElement => el !== null && el.getClientRects().length > 0;
    const tabs = [...document.querySelectorAll<HTMLElement>("[data-testid^='workflow-tab-']")].filter(shown);
    const others = near.map((id) => document.querySelector<HTMLElement>(`[data-testid='${id}']`)).filter(shown);
    const name = (el: HTMLElement): string => el.dataset.testid ?? el.tagName;
    const area = (el: HTMLElement): { l: number; t: number; r: number; b: number } => {
      const box = el.getBoundingClientRect();
      const out = { l: box.left, t: box.top, r: box.right, b: box.bottom };
      const after = getComputedStyle(el, "::after");
      const own = getComputedStyle(el);
      if (after.content === "none" || after.position !== "absolute" || own.position === "static") return out;
      const px = (value: string): number => (value.endsWith("px") ? parseFloat(value) : NaN);
      const edges = [
        box.left + parseFloat(own.borderLeftWidth) + px(after.left),
        box.top + parseFloat(own.borderTopWidth) + px(after.top),
        box.right - parseFloat(own.borderRightWidth) - px(after.right),
        box.bottom - parseFloat(own.borderBottomWidth) - px(after.bottom),
      ];
      if (!edges.every(Number.isFinite)) return out;
      return { l: Math.min(out.l, edges[0]!), t: Math.min(out.t, edges[1]!), r: Math.max(out.r, edges[2]!), b: Math.max(out.b, edges[3]!) };
    };
    const hit = (el: HTMLElement): string => {
      // A disabled shadcn button (save, with nothing to save) takes no pointer events: lend it them.
      const lent = getComputedStyle(el).pointerEvents === "none";
      if (lent) el.style.pointerEvents = "auto";
      const b = el.getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const lands = (x: number, y: number): boolean => {
        const at = document.elementFromPoint(x, y);
        return at !== null && (at === el || el.contains(at));
      };
      const reach = (dx: number, dy: number): number => {
        let n = 0;
        while (n < 60 && lands(cx + dx * (n + 1), cy + dy * (n + 1))) n += 1;
        return n;
      };
      const w = reach(-1, 0) + reach(1, 0) + 1;
      const h = reach(0, -1) + reach(0, 1) + 1;
      if (lent) el.style.pointerEvents = "";
      return w < min || h < min ? `${name(el)} ${Math.round(b.width)}x${Math.round(b.height)} (hit ${w}x${h})` : "";
    };
    const overlaps: string[] = [];
    for (const tab of tabs) {
      const a = area(tab);
      for (const other of [...others, ...tabs.filter((t) => t !== tab)]) {
        const b = area(other);
        const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
        const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
        if (w > 0 && h > 0) overlaps.push(`${name(tab)} x ${name(other)}: ${Math.round(w * 10) / 10}x${Math.round(h * 10) / 10}`);
      }
    }
    return {
      drawn: tabs.map((tab) => tab.getBoundingClientRect().height).filter((h) => h > 35).map((h) => `${h}px`),
      small: [...tabs, ...others].map(hit).filter(Boolean),
      overlaps,
      measured: tabs.length * 100 + others.length,
    };
  }, TOUCH_TARGET_MIN);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "this project's pointer is a finger").toBe(true);
});

test("[TC-PDWEB-138] popups on touch: the edit panel's fields and buttons, and the import dialog's buttons and close, are 44px", async ({ page, request }) => {
  const host = await firstHost(request);
  await ready(page, `/hosts/${host.id}`);
  await page.getByTestId("host-edit").click();
  await expectFingertips(page, page.locator("[data-pdmux-popup='panel']"), "host edit panel", 5);
  await page.keyboard.press("Escape");

  await ready(page, "/workflows");
  await page.getByTestId("workflow-import-open").click();
  await expectFingertips(page, page.getByTestId("workflow-import"), "workflow import dialog", 4);
});

test("[TC-PDWEB-139] the workflow list and the node panel on touch: search, tabs, rows and fields are 44px", async ({ page, request }) => {
  await withWorkflow(request, async (id) => {
    await ready(page, "/workflows");
    await expect(page.locator(`[data-testid='workflow-row-name'][href='/workflows/${id}']`)).toBeVisible();
    // Workflows are off on a new server, and then the list says so with a link to the settings: measured too (it was 20px tall).
    const flags = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
    if (flags.appFlags?.workflowsEnabled !== true) await expect(page.getByTestId("workflows-disabled-settings")).toBeVisible();
    await expectFingertips(page, page.getByTestId("workflows-page"), "workflow list", 6);

    await ready(page, `/workflows/${id}`);
    await page.locator(".svelte-flow__node[data-id='ask']").click();
    await expectFingertips(page, page.getByTestId("workflow-node-panel"), "node panel", 8);
  });
});

/**
 * ⚠ EXCLUSIVE: workflows are off on a new server, and then the list says so with a link to the settings, which was
 * 20px tall on touch (2026-12-17). The test above sees it only while the flag is off, and another file's run may have
 * left it on, so this one turns it off itself and puts it back.
 */
test("[TC-PDWEB-139] with workflows off, the notice's link to the settings is 44px on touch", { tag: "@exclusive" }, async ({ page, request }) => {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: false } })).ok()).toBe(true);
    await ready(page, "/workflows");
    await expect(page.getByTestId("workflows-disabled-settings")).toBeVisible();
    await expectFingertips(page, page.getByTestId("workflows-disabled"), "workflows off notice", 1);
  } finally {
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});

test("[TC-PDFLOW-070] the editor's tabs stay 34px drawn and are pressed in 44px that cross no other control's", async ({ page, request }) => {
  await withWorkflow(request, async (id) => {
    for (const [width, height] of [[390, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      await ready(page, `/workflows/${id}`);
      await expect(page.locator(".svelte-flow__node").first()).toBeVisible();
      // A second manual trigger is a problem: the problems chip is the notice nearest the tabs (8px into the canvas).
      await page.getByTestId("workflow-add-node").click();
      await page.locator("[data-testid='workflow-palette-item'][data-node-type='trigger.manual']").click();
      // The notices are hidden while the node panel is open, so close it first.
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("workflow-problems")).toBeVisible();
      const tabs = await editorTabs(page);
      await page.screenshot({ path: test.info().outputPath(`editor-tabs-${width}x${height}.png`) });
      // Three tabs and the six controls around them.
      expect(tabs.measured, `${width}x${height}: what was measured`).toBe(306);
      expect(tabs.drawn, `${width}x${height}: a tab drawn taller than 35px`).toEqual([]);
      expect(tabs.small, `${width}x${height}: under 44px on touch`).toEqual([]);
      expect(tabs.overlaps, `${width}x${height}: pressable areas that cross`).toEqual([]);
    }
  });
});

test("[TC-PDWEB-140] hosts and settings on touch: the host list, a host's page and the settings tabs are 44px", async ({ page, request }) => {
  const host = await firstHost(request);
  await ready(page, "/hosts");
  await expect(page.getByTestId(`host-open-${host.label}`)).toBeVisible();
  await expectFingertips(page, page.locator("[data-pdmux-region='page']"), "host list", 4);

  await ready(page, `/hosts/${host.id}`);
  await expectFingertips(page, page.locator("[data-pdmux-region='page']"), "host page", 6);

  await ready(page, "/");
  // Every tab this account sees (the phone's window lists them first, then shows one at a time).
  await openSettings(page, "general");
  await page.getByTestId("settings-back").click();
  const tabs = await page.locator("[data-testid^='settings-tab-']:not([data-testid='settings-tab-title'])").evaluateAll((nodes) =>
    nodes.filter((node) => node.getClientRects().length > 0).map((node) => (node as HTMLElement).dataset.testid!.replace("settings-tab-", "")),
  );
  expect(tabs.length, "settings tabs").toBeGreaterThanOrEqual(3);
  await expectFingertips(page, page.getByTestId("settings-dialog"), "settings tab list", tabs.length);
  for (const tab of tabs) {
    await openSettings(page, tab);
    await expectFingertips(page, page.getByTestId(`settings-content-${tab}`), `settings ${tab}`, 1);
  }
});
