import { devices, type Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { readLayout, seedSoloPane, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { inAnyLanguage, text } from "../helpers/catalogue";
import { mockHost } from "../helpers/fleet";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";
import { QUIET, mockApprovals } from "../helpers/attention";

/**
 * The phone's shell after the 2026-12 redesign (B): four places in the tab bar (home, terminals,
 * workflows, hosts), and the terminal's header holding the session on screen, the Git and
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

// A measured box can come back as 43.99997 for a 44px target (sub-pixel noise), so allow half a pixel.
const TOUCH_TARGET_MIN = 43.5;
function expectTouchTarget(size: number, message: string): void {
  expect(size, message).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN);
}

interface HostRow { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }

/**
 * Open every relay socket from here on and keep it silent, for a test that measures the header
 * with no notice on it. Whether the notice shows is the relay's to decide, and a two-worker run held
 * "reconnecting" for over 15 s after a reload (2026-12-13). A silent socket is an open relay that
 * asks nothing of the server (one that never answered a ping is not dropped). Call it after
 * `ensureWorkerSession`, which needs the real relay. The header with the notice is `[TC-PDWEB-136]`.
 */
async function holdRelayOpen(page: Page): Promise<void> {
  await page.routeWebSocket(/\/terminal\/ws/, () => {});
}

let saved: SavedLayout | null = null;
/** The host the worker's pane is on. A test that reads the session from its list calls `ensureWorkerSession` first. */
let paneHost: HostRow | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  paneHost = hosts.find((row) => row.online && row.enabled) ?? hosts.find((row) => row.enabled) ?? null;
  test.skip(!paneHost, "no host to put a pane on");
  // The worker's own session: never a pane another worker or a person types into. The slot joins
  // it or creates it, so the file does not depend on an earlier spec having made it.
  await seedSoloPane(request, saved, workerSessionSlot(paneHost!, "phone-shell"));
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

test("[TC-PDWEB-089] a phone's tabs are the places and the terminal header holds Git and Files", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Workflows switched off: the same four places (the tab stays; its page says runs cannot start).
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
  expect(tabs.map((tab) => tab.id)).toEqual(["shell-tab-home", "shell-tab-terminal", "shell-tab-workflows", "shell-tab-hosts"]);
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
  expectTouchTarget(Math.min(...rows), "a sheet row under 44px");
  await sheet.getByTestId("phone-toggle-git-sheet").click();
  await expect(shell).toHaveAttribute("data-view", "git");
  await expect(sheet).toBeHidden();
  await page.getByTestId("phone-toggle-git").click();
  await expect(shell).toHaveAttribute("data-view", "terminal");
});

test("[TC-PDUI-269] the phone terminal's body takes 75% of the screen at 390×844 and 65% at 320×568", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
  const tall = await bodyRatio(page);
  expect(tall, `the terminal's body is ${Math.round(tall * 100)}% of 390×844, under 75%`).toBeGreaterThanOrEqual(0.75);
  // The smallest common phone.
  await page.setViewportSize({ width: 320, height: 568 });
  await expect
    .poll(() => bodyRatio(page), { message: "the terminal's body is under 65% of 320×568" })
    .toBeGreaterThanOrEqual(0.65);
});

/** The drawn boxes of the terminal's input row and key row, for a finger. */
async function inputRows(page: Page): Promise<{ id: string; w: number; h: number }[]> {
  const pane = page.locator("[data-pdmux-pane]:not([hidden])");
  await expect(pane.getByTestId("terminal-composer-input")).toBeVisible();
  return pane.locator(".pdmux-composer-input, .pdmux-composer-put, .pdmux-composer-send, .pdmux-key").evaluateAll((nodes) =>
    nodes
      .filter((node) => node.getClientRects().length > 0)
      .map((node) => {
        const box = node.getBoundingClientRect();
        return { id: (node as HTMLElement).dataset.testid ?? node.className, w: box.width, h: box.height };
      }),
  );
}

/**
 * The input row and the key row under the phone's terminal (2026-12-14). They were 40px: the
 * composer's field and its two buttons, and every helper key. Measured before (390x844, touch):
 * field, keys and send 40px tall, the put button 38x40. They are 44px now, and the terminal still
 * takes its share ([TC-PDUI-269], 77.5% before, 76.5% after at 390x844; 66.5% and 65.1% at 320x568).
 *
 * The keys' width is the row's: eight cells share it, 35.5px each at 320px, so only their height is
 * asserted. Those are the seven keys of a page and the page button.
 */
test("[TC-PDUI-283] the phone terminal's input row and key row are 44px tall on touch", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
  for (const [width, height] of [[390, 844], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const rows = await inputRows(page);
    await page.screenshot({ path: test.info().outputPath(`input-rows-${width}.png`) });
    expect(rows.filter((row) => row.id.includes("key")).length, "the key row is drawn").toBeGreaterThanOrEqual(5);
    const short = rows.filter((row) => row.h < TOUCH_TARGET_MIN).map((row) => `${row.id} ${Math.round(row.w)}x${Math.round(row.h)}`);
    expect(short, `under 44px tall at ${width}x${height}`).toEqual([]);
    const narrow = rows.filter((row) => /composer-(put|send)/.test(row.id) && row.w < TOUCH_TARGET_MIN).map((row) => `${row.id} ${Math.round(row.w)}px wide`);
    expect(narrow, `a composer button under 44px wide at ${width}x${height}`).toEqual([]);
  }
});

/**
 * A phone on its side (2026-12-14). Below 480px of height the bottom tabs put their label beside the
 * icon on one 40px line, which was the mouse's size: measured before (844x390, touch), each tab 40px
 * tall. A finger's tab is 44px on that line too; a short desktop window keeps 40px.
 */
/**
 * The key row's faces (2026-12-14, reported from a phone on 0.22.0: "the icons sit to the left").
 * The app's preflight makes an `svg` a block, which a button's text-align does not move: every icon
 * key drew its glyph 1px from its left edge, 8.7px off centre at 320, 13.1px at 390 and 15.6px at
 * 430, while the text key was centred. The keys share the row, so its two ends are free alike.
 */
test("[TC-PDUI-287] the phone terminal's keys centre their glyphs, and the row is even at both ends", async ({ page }) => {
  // The terminal's first connect plus three sizes.
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  await expect(page.getByTestId("dashboard-shell")).toHaveAttribute("data-view", "terminal");
  for (const [width, height] of [[320, 568], [390, 844], [430, 932]] as const) {
    await page.setViewportSize({ width, height });
    const row = page.locator("[data-pdmux-pane]:not([hidden]) [data-testid='terminal-keys']");
    await expect(row).toBeVisible();
    const faces = await row.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const keys = [...node.querySelectorAll<HTMLElement>(".pdmux-key")].filter((key) => key.getClientRects().length > 0);
      const glyph = (key: HTMLElement): DOMRect => {
        const icon = key.querySelector("svg");
        if (icon) return icon.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(key);
        return text.getBoundingClientRect();
      };
      return {
        left: keys[0]!.getBoundingClientRect().left - (box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)),
        right: box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight) - keys.at(-1)!.getBoundingClientRect().right,
        icons: keys.filter((key) => key.querySelector("svg")).length,
        words: keys.filter((key) => !key.querySelector("svg")).length,
        off: keys.flatMap((key) => {
          const k = key.getBoundingClientRect();
          const g = glyph(key);
          const dx = g.left + g.width / 2 - (k.left + k.width / 2);
          const dy = g.top + g.height / 2 - (k.top + k.height / 2);
          const name = key.getAttribute("aria-label") ?? key.textContent!.trim();
          return Math.abs(dx) > 1 || Math.abs(dy) > 1 ? [`${name} ${dx.toFixed(1)},${dy.toFixed(1)}`] : [];
        }),
      };
    });
    await row.screenshot({ path: test.info().outputPath(`keys-${width}x${height}.png`) });
    expect(faces.icons, `${width}x${height}: icon keys`).toBeGreaterThanOrEqual(4);
    expect(faces.words, `${width}x${height}: text keys`).toBeGreaterThanOrEqual(1);
    expect(faces.off, `${width}x${height}: a glyph off its key's centre (dx,dy)`).toEqual([]);
    expect(Math.abs(faces.left - faces.right), `${width}x${height}: free ${faces.left.toFixed(1)}px left, ${faces.right.toFixed(1)}px right`).toBeLessThanOrEqual(1);
  }
});

test("[TC-PDUI-284] a landscape phone's bottom tabs are 44px tall on touch", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await mockWorkflowsSwitch(page, true);
  await ready(page, "/terminals");
  const tabs = await page.locator("[data-testid='shell-tabs'] .pdmux-tab").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { id: (node as HTMLElement).dataset.pdmuxTab, h: box.height, w: box.width, bottom: box.bottom, clear: hit !== null && node.contains(hit) };
    }),
  );
  await page.screenshot({ path: test.info().outputPath("tabs-844x390.png") });
  expect(tabs.length, "the bar's places").toBe(4);
  for (const tab of tabs) {
    expectTouchTarget(tab.h, `${tab.id} is ${tab.h}px tall on its side`);
    expectTouchTarget(tab.w, `${tab.id} is under 44px wide`);
    expect(tab.bottom, `${tab.id} is past the screen`).toBeLessThanOrEqual(390 + 0.5);
    expect(tab.clear, `${tab.id} is covered`).toBe(true);
  }
});

test("[TC-PDUI-286] a landscape phone's Home count keeps to its icon's corner and leaves the label whole", async ({ page }) => {
  // Measured before (2026-12-14, 844x390, touch): the count covered the label by 6px (1), 8px (12)
  // and 17px ("99+" over "Ho" in English; 10px over this file's Korean label).
  // Three loads of the shell.
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 844, height: 390 });
  await mockWorkflowsSwitch(page, true);
  // One quiet host: nothing waits but the mocked approvals, so the count is exactly theirs.
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [QUIET] }) : route.fallback()));
  for (const [count, figure] of [[1, "1"], [12, "12"], [120, "99+"]] as const) {
    // The newest route answers first: each round's list replaces the last.
    await mockApprovals(page, count);
    await ready(page, "/terminals");
    const badge = page.getByTestId("shell-tab-count");
    await expect(badge).toHaveAttribute("data-attention-count", String(count));
    await expect(badge.locator("[aria-hidden='true']")).toHaveText(figure);
    const at = await page.getByTestId("shell-tab-home").evaluate((tab) => {
      const box = (node: Element | null): DOMRect => node!.getBoundingClientRect();
      return { tab: box(tab).toJSON() as DOMRect, icon: box(tab.querySelector(".pdmux-tab-icon")).toJSON() as DOMRect, count: box(tab.querySelector("[data-testid='shell-tab-count']")).toJSON() as DOMRect, label: box(tab.querySelector(".pdmux-tab-label")).toJSON() as DOMRect };
    });
    await page.getByTestId("shell-tabs").screenshot({ path: test.info().outputPath(`home-count-${count}-844x390.png`) });
    const crossW = Math.min(at.count.right, at.label.right) - Math.max(at.count.left, at.label.left);
    const crossH = Math.min(at.count.bottom, at.label.bottom) - Math.max(at.count.top, at.label.top);
    const cross = crossW > 0 && crossH > 0 ? `${crossW.toFixed(1)}x${crossH.toFixed(1)}` : "none";
    expect(cross, `${figure}: the count covers the label`).toBe("none");
    expect(at.label.left, `${figure}: the label starts inside the count`).toBeGreaterThanOrEqual(at.count.right);
    // Still the icon's corner: 12px along it and raised above it, as on a phone held upright.
    expect(Math.abs(at.count.left - at.icon.left - 12), `${figure}: the count left the icon's corner`).toBeLessThanOrEqual(0.5);
    expect(at.count.top, `${figure}: the count is not raised over the icon`).toBeLessThan(at.icon.top);
    expect(at.count.left >= at.tab.left && at.count.right <= at.tab.right && at.count.top >= at.tab.top, `${figure}: the count is outside its tab`).toBe(true);
  }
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
    expectTouchTarget(tab.width, `${tab.id} is under 44px wide`);
    expect(tab.clear, `${tab.id} is covered`).toBe(true);
  }
  await page.getByTestId("shell-tab-workflows").click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page.getByTestId("shell-tab-workflows")).toHaveAttribute("aria-current", "page");
});

/** How many of the name's characters are on screen, and whether the host beside it is. */
async function nameOnScreen(page: Page): Promise<{ chars: number; total: number; whole: boolean; host: boolean; phaseText: string }> {
  return page.getByTestId("phone-terminal-head").evaluate((head) => {
    const name = head.querySelector<HTMLElement>("[data-testid='phone-session-name']")!;
    const label = head.querySelector<HTMLElement>("[data-testid='phone-session-label']")!.getBoundingClientRect();
    const host = head.querySelector<HTMLElement>("[data-testid='phone-session-host']");
    const text = name.textContent ?? "";
    const whole = name.scrollWidth <= name.clientWidth + 0.5;
    const hostBox = host?.getBoundingClientRect();
    const mark = head.querySelector<HTMLElement>("[data-pdmux-phase]");
    return {
      // A truncated name loses its last characters to the ellipsis: count what the box holds.
      chars: whole ? text.length : Math.floor((name.clientWidth / name.scrollWidth) * text.length) - 1,
      total: text.length,
      whole,
      host: Boolean(hostBox && hostBox.width > 0 && hostBox.top >= label.top - 0.5 && hostBox.bottom <= label.bottom + 0.5 && hostBox.right <= label.right + 0.5),
      // The state is an icon in the header; its word is for a screen reader only.
      phaseText: mark ? [...mark.childNodes].filter((node) => !(node instanceof HTMLElement && node.classList.contains("sr-only"))).map((node) => node.textContent ?? "").join("").trim() : "",
    };
  });
}

test("[TC-PDWEB-089] the header gives its width to the session's name before the host's", async ({ page, request }) => {
  // The header names the session from the host's list: the session must exist and be listed.
  await ensureWorkerSession(page, request, paneHost!, true);
  await holdRelayOpen(page);
  // The worker's session is `pdmux-e2e-wN`: twelve characters, as long as a real name.
  await page.setViewportSize({ width: 390, height: 844 });
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  await expect(page.getByTestId("phone-session-name")).toHaveText(workerSession());
  await expect(page.getByTestId("phone-notice")).toHaveCount(0, { timeout: 15_000 });
  const wide = await nameOnScreen(page);
  await page.getByTestId("phone-terminal-head").screenshot({ path: test.info().outputPath("head-390.png") });
  expect(wide, "the name is cut at 390").toMatchObject({ whole: true, total: 12, phaseText: "" });

  await page.setViewportSize({ width: 320, height: 568 });
  await expect.poll(async () => (await nameOnScreen(page)).chars, { message: "fewer than 8 of the name's characters at 320" }).toBeGreaterThanOrEqual(8);
  const narrow = await nameOnScreen(page);
  await page.getByTestId("phone-terminal-head").screenshot({ path: test.info().outputPath("head-320.png") });
  // The host gives way first: it is never on screen beside a cut name.
  if (!narrow.whole) expect(narrow.host, "the host stays while the name is cut").toBe(false);
  expect(narrow.phaseText).toBe("");
});

test("[TC-PDWEB-113] the session sheet's rows have the list's menu: rename in place and terminate are a fingertip away", async ({ page, request }) => {
  // The sheet's rows are the host's list: the session must exist and be listed.
  await ensureWorkerSession(page, request, paneHost!, true);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockWorkflowsSwitch(page, false);
  await ready(page, "/terminals");
  await expect(page.getByTestId("phone-session-name")).toHaveText(workerSession());
  await page.getByTestId("phone-session-button").click();
  const sheet = page.getByTestId("phone-session-sheet");
  // The row of the session on screen (another host may have a session of the same name).
  const row = sheet.locator("li").filter({ has: page.locator("[aria-current='true']") });
  const trigger = row.locator(`[data-pdmux-session-menu='${workerSession()}']`);
  // Before (2026-12 review, g): a sheet row only switched sessions; managing one took the
  // session manager, which is gone.
  await expect(trigger).toBeVisible();
  const box = (await trigger.boundingBox())!;
  expectTouchTarget(Math.min(box.width, box.height), "the row's menu is under 44px");

  await trigger.click();
  const menu = page.getByTestId("session-menu");
  for (const id of ["session-menu-rename", "session-menu-output", "session-menu-notes", "session-menu-terminate"]) {
    const item = menu.getByTestId(id);
    await expect(item, `${id} is not in the sheet's menu`).toBeVisible();
    expectTouchTarget((await item.boundingBox())!.height, `${id} is under 44px`);
  }
  await page.screenshot({ path: test.info().outputPath("sheet-menu.png") });

  // Rename happens in the row, in the sheet; Escape leaves the name as it was.
  await menu.getByTestId("session-menu-rename").click();
  const input = sheet.getByTestId("session-list-rename-input");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(workerSession());
  await input.press("Escape");
  await expect(row.locator(`[data-pdmux-phone-session='${workerSession()}']`)).toBeVisible();

  // Terminate asks first; cancelling ends nothing.
  await trigger.click();
  await page.getByTestId("session-menu").getByTestId("session-menu-terminate").click();
  const confirm = page.getByTestId("session-terminate-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm.getByTestId("session-terminate-target")).toContainText(workerSession());
  // Cancel comes before the action.
  await confirm.getByRole("button", { name: inAnyLanguage((language) => text(language, "dash.form.cancel"), { exact: true }) }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByTestId("phone-session-name")).toHaveText(workerSession());
});

test("[TC-PDUI-278] a named and tagged session shows its display name and whole tag chips on one 44px line", async ({ page, request }) => {
  // The accessible name carries the tags only for a session the host lists (with none listed it is
  // only "Choose a session", as at v0.21.0): make the session and wait for the list first.
  await ensureWorkerSession(page, request, paneHost!, true);
  // The line measured has no notice on it.
  await holdRelayOpen(page);
  const tags = [
    { name: "on-call", color: "#f59e0b" },
    { name: "canary", color: "#16a34a" },
    { name: "production-eu-west-1", color: "#e11d48" },
    { name: "customer-facing-checkout", color: "#0ea5e9" },
  ];
  await mockWorkflowsSwitch(page, false);
  // A long name with four tags, then a short name with two short tags: the second has room for whole chips.
  for (const [width, label, shown] of [[320, "Checkout API release train", tags], [390, "Checkout API release train", tags], [390, "Shop", tags.slice(0, 2)]] as const) {
    const slot = { ...workerSessionSlot(paneHost!, "phone-shell"), label, tags: shown };
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [slot], focusId: slot.id, zoomId: null } });
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await ready(page, "/terminals");
    const head = page.getByTestId("phone-terminal-head");
    await expect(page.getByTestId("phone-session-name")).toHaveText(label);
    // The state measured: the host lists the session (the button's name carries its tags) and no
    // notice is on the line.
    await expect(page.getByTestId("phone-session-button")).toHaveAttribute("aria-label", new RegExp(shown[shown.length - 1]!.name));
    await expect(page.getByTestId("phone-notice")).toHaveCount(0);
    await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
    const probe = await head.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const tagsBox = element.querySelector<HTMLElement>("[data-testid='phone-session-tags']")!.getBoundingClientRect();
      const chips = [...element.querySelectorAll<HTMLElement>("[data-testid='phone-session-tags'] .pdmux-pane-tag:not(.pdmux-pane-tag-more)")].filter((chip) => !chip.closest("[data-tags-measure]"));
      const more = element.querySelector<HTMLElement>("[data-testid='phone-session-tags-more']");
      const drawn = [...element.querySelectorAll("*")].filter((node) => !node.closest("[data-tags-measure]") && node.getClientRects().length > 0);
      return {
        height: box.height,
        outside: drawn.filter((node) => { const r = node.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5; }).map((node) => node.getAttribute("class") ?? node.tagName),
        chips: chips.map((chip) => ({ text: chip.textContent, right: chip.getBoundingClientRect().right, height: chip.getBoundingClientRect().height })),
        tagsRight: tagsBox.right,
        ...(() => {
          // How much of the line the label leaves unused: from the last thing drawn in it to the chevron.
          const name = element.querySelector<HTMLElement>("[data-testid='phone-session-name']")!;
          const tagsWidth = tagsBox.width;
          const last = tagsWidth > 0 ? tagsBox.right : name.getBoundingClientRect().right;
          // The next thing on the line: the chevron (the one mark the line may give up), else a notice, else the line's end.
          const next = element.querySelector("[data-testid='phone-session-chevron']") ?? element.querySelector("[data-testid='phone-notice']");
          const edge = next ? next.getBoundingClientRect().left : element.querySelector("[data-testid='phone-session-label']")!.getBoundingClientRect().right;
          return { unused: edge - last, nameCut: name.scrollWidth > name.clientWidth + 0.5 };
        })(),
        more: more?.textContent ?? null,
        label: element.querySelector("[data-testid='phone-session-button']")?.getAttribute("aria-label") ?? "",
      };
    });
    expect(probe.height, `${width}px: the head keeps its 44px`).toBe(44);
    expect(probe.outside.filter((name) => !name.includes("text-muted-foreground")), `${width}px: nothing is clipped by the head`).toEqual([]);
    // 390px has room for a whole chip; at 320px the name takes its share and "+N" may be all that fits.
    expect(probe.chips.length + (probe.more ? 1 : 0), `${width}px: a chip or "+N" shows`).toBeGreaterThanOrEqual(1);
    if (shown.length === 2) expect(probe.chips.length, "a short name and two short tags: whole chips show").toBe(2);
    for (const chip of probe.chips) {
      expect(chip.right, `${width}px: chip ${chip.text} is whole inside its box`).toBeLessThanOrEqual(probe.tagsRight + 0.5);
      expect(chip.height).toBe(18);
    }
    if (probe.chips.length < shown.length) expect(probe.more, `${width}px: +N counts the folded tags`).toBe(`+${shown.length - probe.chips.length}`);
    // The name takes what the chips leave: no empty room beyond the normal 8px gap before the chevron, unless the name is whole.
    if (probe.nameCut) expect(probe.unused, `${width}px: the cut name leaves ${probe.unused}px unused before the chevron`).toBeLessThanOrEqual(8.5);
    expect(probe.label, `${width}px: the accessible name lists every tag`).toContain(shown[shown.length - 1]!.name);
    await head.screenshot({ path: test.info().outputPath(`named-${width}-${shown.length}.png`) });
  }
});

/**
 * The header while the relay reconnects (2026-12-13, capture of this branch at 390x844 and 320x568).
 * The notice sat after the label, and the label was a flex box with no basis: the notice took its
 * whole sentence and the session's name got 0px in English and 28px in Korean. Now the notice is
 * part of the line's fit (`fitPaneHead`): it steps down from the sentence to a word to its icon
 * before the name goes under its 64px floor, and the button's name still carries the sentence.
 */
test("[TC-PDWEB-136] while the relay reconnects the header keeps the session's name, and the notice gives way first", async ({ page, request, baseURL }) => {
  test.setTimeout(90_000);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  const host = hosts.find((row) => row.online && row.enabled) ?? hosts.find((row) => row.enabled);
  test.skip(!host, "no host to put a pane on");
  // Every relay socket is closed as it opens: the relay retries, and the header says it is reconnecting.
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => socket.close());
  await mockWorkflowsSwitch(page, false);
  const tags = [
    { name: "production", color: "#2563eb" },
    { name: "on-call", color: "#2563eb" },
    { name: "customer-facing", color: "#2563eb" },
  ];
  // The session's own name and its host, with no display name and no tags: a listed session on a host
  // that answers, so the header draws the host beside the name. Measured before the fix (2026-12-13,
  // the rebuilt stack): at 320 the name had 63 of its 79px beside a 7px stub of a 91px host; at 390
  // the name was cut by 1px while the host kept 62px.
  const listed = { name: "nightly-build", backend: "native" as const, sessionId: "00000000-0000-4000-8000-0000000000f3", attached: 0, windows: 1 };
  // The stack's own host id: the server draws the first screen from the real host list, and a pane on a
  // host that list lacks is dropped there. It came back only when the layout was read again after the
  // faked list, an order two full runs lost (2026-12-15).
  const answering = mockHost("tablet-grid-host", { id: host!.id, agentVersion: "1.5.0", agentVersionState: "current", sessions: [listed] });
  const cases = [
    { label: "Checkout API release train for the storefront", tags, slot: { hostId: host!.id, kind: "new", session: workerSession() } },
    { label: undefined, tags: [], slot: { hostId: answering.id as string, kind: "attach", backend: "native", session: listed.name, sessionId: listed.sessionId } },
  ];
  for (const language of ["en", "ko"] as const) {
    await page.context().addCookies([{ name: "locale", value: language, url: baseURL! }]);
    for (const shape of cases) {
      if (shape.label) await page.unroute("**/api/hosts");
      else await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [answering] }) : route.fallback()));
      const slot = { id: "phone-shell", ...shape.slot, ...(shape.label ? { label: shape.label, tags: shape.tags } : {}) };
      await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [slot], focusId: slot.id, zoomId: null } });
      for (const [width, height] of [[390, 844], [320, 568]] as const) {
        await page.setViewportSize({ width, height });
        await ready(page, "/terminals");
        const where = `${language} ${width}px ${shape.tags.length ? "named and tagged" : "session and host"}`;
        if (!shape.label) {
          await expect(page.getByTestId("phone-session-name")).toHaveText(listed.name);
          // The faked list has arrived: the button's name says the session and the faked host.
          await expect(page.getByTestId("phone-session-button")).toHaveAttribute("aria-label", new RegExp(String(answering.label)));
        }
        const notice = page.getByTestId("phone-notice");
        await expect(notice, `${where}: no reconnecting notice to measure`).toBeVisible({ timeout: 20_000 });
        await expect(notice).toHaveAttribute("title", text(language, "dash.terminal.reconnecting"));
        if (shape.tags.length) await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
        const probe = await page.getByTestId("phone-terminal-head").evaluate((element) => {
          const box = element.getBoundingClientRect();
          const name = element.querySelector<HTMLElement>("[data-testid='phone-session-name']")!;
          const notice = element.querySelector<HTMLElement>("[data-testid='phone-notice']")!;
          const words = [...notice.querySelectorAll<HTMLElement>("span")];
          const drawn = [...element.querySelectorAll("*")].filter((node) => !node.closest("[data-tags-measure]") && node.getClientRects().length > 0);
          return {
            name: name.getBoundingClientRect().width,
            // Whole: as wide as its measured text (`scrollWidth` rounds, and hid a 0.3px cut that drew an ellipsis).
            nameWhole: name.scrollWidth <= name.clientWidth + 0.5 && name.getBoundingClientRect().width >= (element.querySelector("[data-tags-measure] [data-probe='name']")?.getBoundingClientRect().width ?? 0) - 0.1,
            nameNatural: element.querySelector("[data-tags-measure] [data-probe='name']")?.getBoundingClientRect().width ?? name.scrollWidth,
            host: (() => {
              const host = element.querySelector<HTMLElement>("[data-testid='phone-session-host']");
              return host && host.getClientRects().length > 0 ? { width: host.getBoundingClientRect().width, natural: host.scrollWidth } : null;
            })(),
            form: notice.getAttribute("data-form"),
            noticeCut: words.some((word) => word.scrollWidth > word.clientWidth + 0.5),
            noticeRight: notice.getBoundingClientRect().right,
            chips: element.querySelectorAll("[data-testid='phone-session-tags'] .pdmux-pane-tag").length,
            outside: drawn.filter((node) => { const r = node.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5; }).map((node) => node.getAttribute("class") ?? node.tagName),
            label: element.querySelector("[data-testid='phone-session-button']")?.getAttribute("aria-label") ?? "",
            right: element.querySelector("[data-testid='phone-session-label']")!.getBoundingClientRect().right,
          };
        });
        await page.getByTestId("phone-terminal-head").screenshot({ path: test.info().outputPath(`reconnecting-${language}-${width}-${shape.tags.length}.png`) });
        if (!probe.nameWhole) expect(probe.name, `${where}: the session's name is ${probe.name}px beside the ${probe.form} notice`).toBeGreaterThanOrEqual(63.5);
        expect(probe.noticeCut, `${where}: the notice is cut (form ${probe.form})`).toBe(false);
        expect(probe.noticeRight, `${where}: the notice runs out of the line`).toBeLessThanOrEqual(probe.right + 0.5);
        if (shape.tags.length) expect(probe.chips, `${where}: the tags are gone, not even "+N"`).toBeGreaterThanOrEqual(1);
        if (!shape.label) {
          // The name before the host: whole while the host has room to give, and the host is not a stub.
          expect(probe.nameWhole, `${where}: the name is cut to ${probe.name.toFixed(1)}px of ${probe.nameNatural.toFixed(1)}px beside a ${(probe.host?.width ?? 0).toFixed(1)}px host`).toBe(true);
          if (probe.host) expect(probe.host.width, `${where}: the host is a ${probe.host.width.toFixed(1)}px stub of ${probe.host.natural}px`).toBeGreaterThanOrEqual(Math.min(47.5, probe.host.natural));
        }
        expect(probe.outside.filter((name) => !name.includes("text-muted-foreground")), `${where}: drawn outside the head`).toEqual([]);
        expect(probe.label, `${where}: the button's name carries the notice`).toContain(text(language, "dash.terminal.reconnecting"));
      }
    }
  }
});
