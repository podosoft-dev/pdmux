import { e2eWorker } from "../helpers/pdmux-accounts";
import { expect, test, type Page } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openSidebar } from "../helpers/shell";
import { mockHost, mockUpdate, type MockHost } from "../helpers/fleet";
import { inAnyLanguage, text } from "../helpers/catalogue";

/**
 * The popup rules of the 2026-12 redesign (design contract §6 rule 4), measured.
 *
 * Before it, the settings dialog opened the host list, which opened a host form, which
 * opened an install dialog over it: three windows deep, each with its own footer order.
 * There is now ONE edit panel (right side, 480px; a bottom sheet on a phone), ONE confirm
 * (400px; a bottom sheet on a phone) and a settings window that holds settings only.
 *
 * The fleet is mocked: nothing here creates or deletes a host on the shared stack.
 */

const BUILD = mockHost("popups-build");
const DB = mockHost("popups-db");

async function fleet(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: [BUILD, DB] satisfies MockHost[] }) : route.fallback(),
  );
}

/** Every popup surface on screen, with the role its footer buttons play, left to right. */
async function popups(page: Page): Promise<{ kind: string; buttons: string[] }[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-pdmux-popup]")].map((node) => ({
      kind: node.dataset.pdmuxPopup ?? "",
      buttons: [...node.querySelectorAll<HTMLElement>("[data-pdmux-popup-button]")]
        .filter((button) => button.getClientRects().length > 0)
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
        .map((button) => button.dataset.pdmuxPopupButton ?? ""),
    })),
  );
}

async function box(page: Page, selector: string) {
  const found = await page.locator(selector).boundingBox();
  expect(found, `${selector} is not drawn`).not.toBeNull();
  return found!;
}

async function openEdit(page: Page, label: string): Promise<void> {
  await page.getByTestId(`host-menu-${label}`).click();
  await page.getByTestId(`host-edit-${label}`).click();
  await expect(page.locator("[data-pdmux-popup='panel']")).toBeVisible();
}

/** Mock one host's page reads: the host itself and empty collections. */
async function hostPage(page: Page, host: MockHost): Promise<void> {
  await page.route(`**/api/hosts/${String(host.id)}**`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith(`/hosts/${String(host.id)}`) ? host : [] });
  });
}

/** Filled (default variant) buttons on screen, outside any open popup. */
async function filledButtons(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-slot='button']")]
      .filter((button) => button.getClientRects().length > 0 && !button.closest("[data-pdmux-popup], [role='dialog']"))
      .filter((button) => button.classList.contains("bg-primary"))
      .map((button) => button.dataset.testid ?? button.textContent?.trim() ?? ""),
  );
}

test.describe("popups", () => {
  test("[TC-PDWEB-091] no popup opens on top of a popup, except a confirm", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page);
    await ready(page, "/hosts");

    // Add a host: the install command is a STEP of the same panel, not a dialog over it.
    await page.getByTestId("host-add").click();
    await expect(page.getByTestId("host-form-steps")).toBeVisible();
    expect((await popups(page)).map((popup) => popup.kind)).toEqual(["panel"]);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-pdmux-popup]")).toHaveCount(0);

    // The install command from a row's menu is the same panel on its install step.
    await page.getByTestId("host-menu-popups-build").click();
    await page.getByTestId("host-install-popups-build").click();
    await expect(page.getByTestId("enroll-step")).toBeVisible();
    expect((await popups(page)).map((popup) => popup.kind)).toEqual(["panel"]);
    await page.keyboard.press("Escape");

    // The one exception: a confirm over the panel it was asked from.
    await openEdit(page, "popups-build");
    await page.getByTestId("host-form-delete").click();
    await expect(page.getByTestId("host-delete")).toBeVisible();
    expect((await popups(page)).map((popup) => popup.kind).sort()).toEqual(["confirm", "panel"]);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("host-delete")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Inside settings, an AI program is edited in place of its list, not in a dialog over it.
    await ready(page, "/terminals?preferences=aiPrograms");
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await page.getByTestId("ai-program-add").click();
    await expect(page.getByTestId("ai-program-dialog")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    // Its own Cancel and Save; the window's footer gives way while it is drawn.
    await expect(page.getByTestId("settings-footer")).toHaveCount(0);
    await page.getByTestId("ai-program-dialog-back").click();
    await expect(page.getByTestId("settings-footer")).toBeVisible();
  });

  test("[TC-PDWEB-093] footers put delete far left, then cancel, then the action", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page);
    await ready(page, "/hosts");
    await openEdit(page, "popups-build");
    const [panel] = await popups(page);
    expect(panel!.buttons).toEqual(["delete", "cancel", "primary"]);
    // Delete is apart from the other two, at the panel's start edge.
    const remove = await box(page, "[data-pdmux-popup-button='delete']");
    const cancel = await box(page, "[data-pdmux-popup='panel'] [data-pdmux-popup-button='cancel']");
    const sheet = await box(page, "[data-pdmux-popup='panel']");
    expect(remove.x - sheet.x, "delete is not at the start edge").toBeLessThan(40);
    expect(cancel.x - (remove.x + remove.width), "delete sits beside cancel").toBeGreaterThan(80);

    await page.getByTestId("host-form-delete").click();
    const confirm = (await popups(page)).find((popup) => popup.kind === "confirm");
    expect(confirm!.buttons).toEqual(["cancel", "primary"]);
  });

  test("[TC-PDWEB-095] the edit panel is 480px at the right, with no blur; on a wide screen it docks beside the page", async ({ page }) => {
    await fleet(page);
    for (const [width, scrim] of [[1440, false], [1100, true]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await ready(page, "/hosts");
      await openEdit(page, "popups-build");
      const sheet = await box(page, "[data-pdmux-popup='panel']");
      expect(Math.round(sheet.width), `panel width at ${width}`).toBe(480);
      expect(Math.round(sheet.x + sheet.width), `panel is not at the right edge at ${width}`).toBe(width);
      expect(Math.round(sheet.height)).toBe(900);
      const overlay = await page.evaluate(() => {
        const node = [...document.querySelectorAll<HTMLElement>("[data-slot='dialog-overlay']")].at(-1);
        if (!node) return null;
        const style = getComputedStyle(node);
        return { background: style.backgroundColor, blur: style.backdropFilter };
      });
      expect(overlay, "no overlay").not.toBeNull();
      expect(overlay!.blur === "none" || overlay!.blur === "", `the overlay blurs: ${overlay!.blur}`).toBe(true);
      const transparent = /rgba\(0, 0, 0, 0\)|transparent/.test(overlay!.background);
      expect(transparent, `scrim at ${width}: ${overlay!.background}`).toBe(!scrim);
      if (!scrim) {
        // No scrim means the panel DOCKS: the page narrows beside it, so no table cell is under
        // it, and the row being edited is on screen and marked.
        const under = await page.evaluate((left) =>
          [...document.querySelectorAll("[data-testid='hosts-panel'] td, [data-testid='hosts-panel'] th")]
            .filter((cell) => cell.getClientRects().length > 0 && cell.getBoundingClientRect().right > left + 1).length,
        sheet.x);
        expect(under, "table cells are under the docked panel").toBe(0);
        const edited = page.locator(`[data-pdmux-host-row='${String(BUILD.id)}']`);
        await expect(edited).toHaveAttribute("aria-selected", "true");
        await expect(edited).toBeInViewport();
      }
      await page.keyboard.press("Escape");
    }
  });

  test("[TC-PDWEB-092] on a phone the panel and the confirm are bottom sheets, and settings fills the screen", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await fleet(page);
    await ready(page, "/hosts");
    await openEdit(page, "popups-build");
    const sheet = await box(page, "[data-pdmux-popup='panel']");
    expect(Math.round(sheet.width)).toBe(390);
    expect(Math.round(sheet.y + sheet.height), "the panel is not on the bottom edge").toBe(844);
    expect(sheet.y, "the panel covers the whole screen").toBeGreaterThan(40);
    for (const button of await page.locator("[data-pdmux-popup='panel'] [data-pdmux-popup-footer] button").all()) {
      expect((await button.boundingBox())!.height, "a footer button is shorter than a fingertip").toBeGreaterThanOrEqual(44);
    }

    await page.getByTestId("host-form-delete").click();
    const confirm = await box(page, "[data-pdmux-popup='confirm']");
    expect(Math.round(confirm.width)).toBe(390);
    expect(Math.round(confirm.y + confirm.height), "the confirm is not on the bottom edge").toBe(844);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // Settings: the whole screen, its tab list first, then one tab with a way back.
    await ready(page, "/terminals");
    await page.goto("/terminals?preferences=general");
    const window = page.getByTestId("settings-dialog");
    await expect(window).toBeVisible();
    const frame = await box(page, "[data-testid='settings-dialog']");
    expect([Math.round(frame.x), Math.round(frame.y), Math.round(frame.width), Math.round(frame.height)]).toEqual([0, 0, 390, 844]);
    await expect(window).toHaveAttribute("data-pdmux-settings-view", "tab");
    await page.getByTestId("settings-back").click();
    await expect(window).toHaveAttribute("data-pdmux-settings-view", "list");
    await expect(page.getByTestId("settings-pane")).toBeHidden();
    await page.getByTestId("settings-tab-terminal").click();
    await expect(page.getByTestId("settings-nav")).toBeHidden();
    await expect(page.getByTestId("settings-content-terminal")).toBeVisible();
  });

  test("[TC-PDWEB-094] a tab that applies at once has no save button; a draft tab has cancel and save, no OK", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals?preferences=terminal");
    const footer = page.getByTestId("settings-footer");
    for (const tab of ["terminal", "fleet"]) {
      await page.getByTestId(`settings-tab-${tab}`).click();
      await expect(footer).toHaveAttribute("data-pdmux-settings-footer", "draft");
      await expect(footer.getByTestId("settings-save")).toBeVisible();
      await expect(footer.getByTestId("settings-cancel")).toBeVisible();
      await expect(page.getByTestId("settings-ok")).toHaveCount(0);
    }
    // Language and theme change the screen at once, so General has no draft either.
    for (const tab of ["general", "access", "aiPrograms", "httpConnections", "hostCredentials"]) {
      await page.getByTestId(`settings-tab-${tab}`).click();
      await expect(footer).toHaveAttribute("data-pdmux-settings-footer", "immediate");
      await expect(footer.getByTestId("settings-save")).toHaveCount(0);
      await expect(footer.getByTestId("settings-immediate")).toBeVisible();
      await expect(footer.getByTestId("settings-done")).toBeVisible();
    }
    // Hosts are not a tab any more.
    await expect(page.getByTestId("settings-tab-hosts")).toHaveCount(0);

    // ⚠ A TOAST NEVER COVERS THE FOOTER (2026-12 smoke): the toaster's lift was sized for the old
    // 52rem dialog, so at 1440×900 a failed save's toast sat on Save and Cancel. A failed save is
    // exactly when the person needs those buttons. The save is mocked: nothing is written.
    await page.route("**/api/fleet/settings", (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "mocked failure" } } })
        : route.fallback(),
    );
    for (const [width, height] of [[1440, 900], [900, 640]] as const) {
      await page.setViewportSize({ width, height });
      await ready(page, "/terminals?preferences=fleet");
      const field = page.getByTestId("fleet-field-heartbeatSec");
      await field.fill(String(Number(await field.inputValue()) === 31 ? 32 : 31));
      await footer.getByTestId("settings-save").click();
      const toast = page.locator("[data-sonner-toast][data-visible='true']").first();
      await expect(toast).toBeVisible();
      await expect(page.getByTestId("settings-dialog")).toBeVisible();
      await page.waitForTimeout(500);
      const over = await page.evaluate(() => {
        const toasts = [...document.querySelectorAll("[data-sonner-toast][data-visible='true']")].map((node) => node.getBoundingClientRect());
        const buttons = [...document.querySelectorAll("[data-testid='settings-footer'] button, [data-testid='settings-close']")];
        return buttons
          .filter((button) => {
            const b = button.getBoundingClientRect();
            return toasts.some((t) => t.left < b.right && t.right > b.left && t.top < b.bottom && t.bottom > b.top);
          })
          .map((button) => button.getAttribute("data-testid"));
      });
      expect(over, `a toast covers the dialog's buttons at ${width}x${height}`).toEqual([]);
    }
  });

  test("[TC-PDWEB-096] the account menu is one list: theme, account, console, sign out, version", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    await page.locator("[data-testid='shell-user']:visible").first().click();
    const menu = page.getByTestId("shell-user-menu");
    await expect(menu).toBeVisible();
    const ids = await menu.locator("[data-testid^='shell-user-']").evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLElement).dataset.testid ?? "").filter((id) => !id.startsWith("shell-user-theme-")),
    );
    const order = ["shell-user-identity", "shell-user-theme", "shell-user-account", "shell-user-signout", "shell-user-version"];
    expect(ids.filter((id) => order.includes(id))).toEqual(order.filter((id) => ids.includes(id)));
    for (const id of ["shell-user-account", "shell-user-signout", "shell-user-version"]) expect(ids).toContain(id);
    // No navigation: the rail holds the places and the gear.
    for (const id of ["shell-user-settings", "shell-user-sessions", "shell-user-hosts"]) expect(ids).not.toContain(id);
  });

  /**
   * ⚠ SIGNS THE WORKER OUT. Better Auth refuses sign-out from an origin it does not trust,
   * so this runs on the integration stack, not on a worktree's own dev port.
   */
  test("[TC-PDWEB-097] signing out from the account menu lands on the sign-in page", async ({ browser, baseURL }) => {
    // A worktree's web dev server (ports 5101 and up) is not an origin Better Auth trusts.
    test.skip(/:51\d\d$/.test(new URL(baseURL ?? "http://localhost").host), "sign-out is refused on a worktree's dev port");
    // A session of its own: signing out the worker's shared session sent every later test in
    // this worker to the sign-in page.
    const account = e2eWorker(test.info().parallelIndex);
    // An empty state: `browser.newContext` in a test takes the project's `use`, the worker's
    // cookies included, and a multi-session sign-out ends every session the browser holds.
    const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, storageState: { cookies: [], origins: [] } });
    const origin = { origin: new URL(baseURL ?? "http://localhost:5001").origin };
    const signedIn = await context.request.post("/api/auth/sign-in/email", { data: { email: account.email, password: account.password }, headers: origin });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    const session = (await (await context.request.get("/api/auth/get-session")).json()) as { session?: { activeOrganizationId?: string | null } } | null;
    if (!session?.session?.activeOrganizationId) {
      const owner = (await (await context.request.get("/api/auth/organization/list")).json()) as { id: string }[];
      if (owner[0]) await context.request.post("/api/auth/organization/set-active", { data: { organizationId: owner[0].id }, headers: origin });
    }
    const page = await context.newPage();
    await ready(page, "/terminals");
    await page.locator("[data-testid='shell-user']:visible").first().click();
    await page.getByTestId("shell-user-signout").click();
    await expect(page).toHaveURL((url) => url.pathname === "/login");
    await context.close();
  });
});

test.describe("hosts page", () => {
  test("[TC-PDHOST-039] hosts are a page: search, state chips and a table", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page);
    await ready(page, "/hosts");
    await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
    await expect(page.getByTestId("shell-nav-hosts")).toHaveAttribute("aria-current", "page");
    const rows = page.getByTestId("hosts-panel").locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await page.getByTestId("hosts-search").fill("db");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("popups-db");
    await page.getByTestId("hosts-search").fill("");
    await expect(page.getByTestId("hosts-chip-all")).toHaveAttribute("aria-pressed", "true");
  });

  test("[TC-PDWEB-098] one filled button per screen", async ({ page }) => {
    /**
     * REVIEWED (2026-12): the host page filled every card's add button like the page's own main
     * action, so the eye had five places to go. A screen has at most one filled button; the
     * others are outline. Measured on the hosts page and on both kinds of host page.
     * Five full page loads: 13 to 18 s alone and up to 30.3 s in a full run (2026-12-15).
     */
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const never = mockHost("popups-new", { lastSeenAt: null, online: false, connected: false, agentVersion: null, agentVersionState: "unknown" });
    const current = mockHost("popups-live", { agentVersion: "1.5.0", agentVersionState: "current" });
    await page.route("**/api/hosts", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: [BUILD, DB, never, current] satisfies MockHost[] }) : route.fallback(),
    );
    for (const host of [BUILD, never, current]) await hostPage(page, host);

    await ready(page, "/hosts");
    await expect(page.getByTestId("hosts-panel")).toBeVisible();
    expect(await filledButtons(page), "hosts page").toHaveLength(1);

    for (const host of [BUILD, current, never]) {
      await ready(page, `/hosts/${String(host.id)}`);
      await expect(page.getByTestId("host-header")).toBeVisible();
      await expect(page.getByTestId("host-services")).toBeVisible();
      const filled = await filledButtons(page);
      expect(filled.length, `${String(host.label)}: ${filled.join(", ")}`).toBeLessThanOrEqual(1);
    }

    // A never-connected host offers the install command once: in the header, not again in the card.
    await ready(page, `/hosts/${String(never.id)}`);
    await expect(page.getByTestId("host-no-agent")).toBeVisible();
    await expect(page.getByRole("button", { name: inAnyLanguage((language) => text(language, "dash.enroll.menu")) })).toHaveCount(1);
  });

  test("[TC-PDWEB-104] a refused update is one chip in the table and its own line on the host page", async ({ page }) => {
    /**
     * REVIEWED on real data (2026-12): every host on a stack had a refused update, and each table
     * row printed the whole 90-character sentence in red, two lines high. A row says it in one
     * word, the chip explains it, and the host page gives the sentence its own line. On a phone
     * the facts line wrapped so that a separator dot began a line of its own.
     */
    const refused = mockHost("popups-refused", {
      agentVersion: "1.4.0",
      lastUpdate: mockUpdate(0, 0, { phase: "failed", code: "NO_RESTART_SOURCE", targetVersion: "1.5.0" }),
    });
    const quiet = mockHost("popups-quiet", { agentVersion: "1.5.0", agentVersionState: "current" });
    await page.route("**/api/hosts", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: [refused, quiet] satisfies MockHost[] }) : route.fallback(),
    );
    await hostPage(page, refused);
    const sentence = inAnyLanguage((language) => text(language, "dash.agent.reason.NO_RESTART_SOURCE"));

    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/hosts");
    const row = page.getByRole("row").filter({ hasText: "popups-refused" });
    const other = page.getByRole("row").filter({ hasText: "popups-quiet" });
    await expect(row).toBeVisible();
    const [high, normal] = [(await row.boundingBox())!.height, (await other.boundingBox())!.height];
    expect(high, "the refused row stays one line high").toBeLessThanOrEqual(normal + 1);
    await expect(row).not.toContainText(sentence);
    const chip = row.locator("[data-pdmux-update-chip]:visible");
    await expect(chip).toBeVisible();
    await expect(chip).toContainText(inAnyLanguage((language) => text(language, "dash.agent.chip.failed")));
    await chip.focus();
    await expect(page.locator("[data-pdmux-update-chip-content]")).toContainText(sentence);

    await ready(page, `/hosts/${String(refused.id)}`);
    const line = page.getByTestId("host-update-failure");
    await expect(line).toContainText(sentence);
    await expect(page.getByTestId("host-facts")).not.toContainText(sentence);

    // On a phone, at every width from 320 to 420: where a wrap falls depends on the width, so
    // one or two sizes would pass by luck (390 and 320 both did, on the broken markup).
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, `/hosts/${String(refused.id)}`);
    await expect(page.getByTestId("host-update-failure")).toBeVisible();
    for (let width = 320; width <= 420; width += 2) {
      await page.setViewportSize({ width, height: 844 });
      // No line box of the facts begins with a separator.
      const starts = await page.getByTestId("host-facts").evaluate((facts) => {
        const range = document.createRange();
        range.selectNodeContents(facts);
        const boxes = [...range.getClientRects()].filter((box) => box.width > 0);
        const lefts = Math.min(...boxes.map((box) => box.left));
        const bad: string[] = [];
        const walker = document.createTreeWalker(facts, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent ?? "";
          for (let i = 0; i < text.length; i++) {
            if (text[i] !== "\u00b7") continue;
            const char = document.createRange();
            char.setStart(node, i);
            char.setEnd(node, i + 1);
            const box = char.getBoundingClientRect();
            if (box.width > 0 && Math.abs(box.left - lefts) < 2) bad.push(`${Math.round(box.top)}`);
          }
        }
        return bad;
      });
      expect(starts, `a separator begins a line at ${width}`).toEqual([]);
    }
  });

  test("[TC-PDWEB-104] the host page says how long a host has been gone, and draws no empty readings", async ({ page }) => {
    /**
     * REVIEWED (2026-12): the facts line began with a bare date that, for a connected host, was
     * just "now"; and a disconnected host's resource card was four rows of dashes and two
     * "no budget reported". A connected host shows no time (its chip says connected); a
     * disconnected one says how long, in the list's words, with the date as the title; and a card
     * with no readings is one muted line, keeping its place and title.
     */
    const live = mockHost("popups-live2", { agentVersion: "1.5.0", agentVersionState: "current" });
    const gone = mockHost("popups-gone", {
      agentVersion: "1.5.0",
      agentVersionState: "current",
      online: false,
      connected: false,
      lastSeenAt: new Date(Date.now() - 2 * 3_600_000 - 60_000).toISOString(),
      usage: [],
    });
    await page.route("**/api/hosts", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: [live, gone] satisfies MockHost[] }) : route.fallback(),
    );
    for (const host of [live, gone]) await hostPage(page, host);
    await page.setViewportSize({ width: 1440, height: 900 });

    await ready(page, `/hosts/${String(live.id)}`);
    await expect(page.getByTestId("host-facts")).toBeVisible();
    await expect(page.getByTestId("host-last-seen")).toHaveCount(0);
    await expect(page.getByTestId("host-facts")).not.toContainText(/\d{1,2}:\d{2}/);

    await ready(page, `/hosts/${String(gone.id)}`);
    const seen = page.getByTestId("host-last-seen");
    await expect(seen).toContainText(
      inAnyLanguage((language) => text(language, "shellNav.list.disconnected", { age: text(language, "pdmux.pane.activity.hours", { n: 2 }) })),
    );
    await expect(seen).toHaveAttribute("title", /\d/);
    const card = page.getByTestId("host-usage");
    await expect(card).toBeVisible();
    await expect(card).not.toContainText("—");
    await expect(card.getByTestId("host-usage-resources")).toHaveCount(0);
    await expect(card.getByTestId("host-usage-empty")).toBeVisible();
  });

  test("[TC-PDWEB-099] an update refusal reads as a sentence, at both widths", async ({ page }) => {
    /**
     * REVIEWED (2026-12): the host page printed the agent's refusal code `NO_RESTART_SOURCE` as
     * it came, and at 390 the line was not there at all. The code is a grouping key for filters;
     * a person reads the catalogue's sentence.
     */
    const refused = mockHost("popups-refused", {
      agentVersion: "1.4.0",
      lastUpdate: mockUpdate(0, 0, { phase: "failed", code: "NO_RESTART_SOURCE", targetVersion: "1.5.0" }),
    });
    await page.route("**/api/hosts", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: [refused] satisfies MockHost[] }) : route.fallback(),
    );
    await hostPage(page, refused);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 900 ? 900 : 844 });
      await ready(page, `/hosts/${String(refused.id)}`);
      const reason = page.locator("[data-pdmux-update-reason='NO_RESTART_SOURCE']");
      await expect(reason, `at ${width}`).toBeVisible();
      await expect(reason).toContainText(inAnyLanguage((language) => text(language, "dash.agent.reason.NO_RESTART_SOURCE")));
      await expect(page.getByTestId("host-page")).not.toContainText("NO_RESTART_SOURCE");
    }
  });

  test("[TC-PDWEB-100] the fleet tabs stay one line on a phone, and scroll sideways", async ({ page }) => {
    // REVIEWED (2026-12): they wrapped onto two lines at 390 and three at 320.
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      await ready(page, "/terminals?preferences=fleet");
      const strip = page.locator("[data-testid='fleet-tabs'] [role='tablist']");
      await expect(strip).toBeVisible();
      const tops = await strip.locator("[role='tab']").evaluateAll((tabs) => [...new Set(tabs.map((tab) => Math.round(tab.getBoundingClientRect().top)))]);
      expect(tops, `one line at ${width}`).toHaveLength(1);
      const box = await strip.boundingBox();
      expect(box!.x + box!.width, `the strip stays inside ${width}`).toBeLessThanOrEqual(width);
      // Whatever does not fit is reached by scrolling, and the end says so until it is reached.
      if (await strip.evaluate((node) => node.scrollWidth > node.clientWidth + 1)) {
        await expect(strip).toHaveAttribute("data-pdmux-clipped-end", "");
        await strip.evaluate((node) => node.scrollTo({ left: node.scrollWidth }));
        await expect(strip).not.toHaveAttribute("data-pdmux-clipped-end");
        const last = await strip.locator("[role='tab']").last().boundingBox();
        expect(last!.x + last!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
      }
    }
  });

  test("[TC-PDHOST-040] the old settings addresses land on the hosts pages", async ({ page }) => {
    await fleet(page);
    await page.goto("/?preferences=hosts");
    await expect(page).toHaveURL((url) => url.pathname === "/hosts" && url.search === "");
    await expect(page.getByTestId("hosts-panel")).toBeVisible();
    await page.goto(`/terminals?preferences=hosts&host=${String(BUILD.id)}`);
    await expect(page).toHaveURL((url) => url.pathname === `/hosts/${String(BUILD.id)}`);
    await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
  });

  test("[TC-PDHOST-041] the list column's host menu edits the host in the same panel", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page);
    await ready(page, "/terminals");
    // The worker's saved layout may have the column collapsed (another spec's state): open it.
    await openSidebar(page);
    const row = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${String(BUILD.id)}']`);
    await expect(row).toBeVisible();
    await row.hover();
    await row.locator("[data-pdmux-host-menu]").click();
    await page.getByTestId("host-menu-edit").click();
    await expect(page.locator("[data-pdmux-popup='panel']")).toBeVisible();
    await expect(page.getByTestId("host-label")).toHaveValue("popups-build");
    await expect(page).toHaveURL((url) => url.pathname === "/terminals");
  });
});
