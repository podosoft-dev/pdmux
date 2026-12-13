import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** [TC-PDDESKTOP-026] Shared real-rendering contract for web and Electron. */
/**
 * ⚠ THIS RUN SAVES ON THE SIGNED-IN ACCOUNT, SO IT PUTS BACK WHAT IT FOUND, ALSO WHEN A STEP THROWS.
 * Picking a language in General writes the account's language (`PUT /account/locale`). On 2026-12-12 a
 * run that stopped partway left the shared e2e account with a saved `en`, which overrides the locale
 * cookie, so every later Korean spec drew English. The language is read first and restored in a
 * `finally`. The theme-and-language record (`/api/desktop/appearance`) has no delete, so it is
 * served from the browser and never written. Terminal settings live in the browser's own storage in
 * the web app, and the fleet save is mocked below.
 */
export async function verifySettingsDialog(page, directory, options = {}) {
  const origin = new URL(page.url()).origin;
  const headers = { origin };
  const read = async () => (await (await page.request.get(`${origin}/api/auth/get-session`, { headers })).json())?.user?.locale ?? null;
  const savedLocale = await read();
  const appearance = await page.request.get(`${origin}/api/desktop/appearance`, { headers });
  let record = appearance.ok() ? await appearance.json().catch(() => null) : null;
  await page.route("**/api/desktop/appearance", async route => {
    if (route.request().method() === "PUT") record = route.request().postDataJSON();
    await route.fulfill({ json: record });
  });
  try { return await runSettingsDialogChecks(page, directory, options); }
  finally {
    await page.unroute("**/api/desktop/appearance").catch(() => undefined);
    // The desktop app's local workspace has no account language (`languageStore`): the run picks the
    // language back in the window, and the record above was never written.
    if (options.desktop) return;
    const put = await page.request.put(`${origin}/api/account/locale`, { headers, data: { locale: savedLocale } });
    assert.ok(put.ok(), `put the account language back: ${put.status()}`);
    assert.equal(await read(), savedLocale, "The account language is what it was before the run");
  }
}

async function runSettingsDialogChecks(page, directory, { desktop = false } = {}) {
  await mkdir(directory, { recursive: true });
  const origin = new URL(page.url()).origin;
  // A phone has no rail: settings open from Home's avatar menu, so the run starts on Home.
  const phone = (await page.locator('[data-testid="shell-rail-settings"]:visible, [data-testid="shell-nav-settings"]:visible').count()) === 0;
  if (phone) { await page.getByTestId("shell-tab-home").click(); await page.waitForURL(url => url.pathname === "/"); }
  const start = await page.evaluate(() => {
    const grid = document.querySelector("[data-testid=\"dashboard-shell\"]");
    if (grid) grid.__settingsProbe = "preserved";
    return { sidebar: document.querySelector('[data-testid="dashboard-shell"]').getAttribute("data-sidebar"), path: location.pathname, view: document.querySelector('[data-testid="dashboard-shell"]').getAttribute("data-view") };
  });
  async function open() {
    const gear = page.locator('[data-testid="shell-rail-settings"]:visible, [data-testid="shell-nav-settings"]:visible').first();
    if (await gear.count() === 0) {
      // A phone has no rail: Home's avatar menu carries the settings the rail's gear gives elsewhere.
      await page.getByTestId("shell-user").click();
      await page.getByTestId("shell-user-menu").waitFor();
      await page.getByTestId("shell-user-settings").click();
    } else {
      await page.getByTestId("shell-user").click();
      const menu = page.getByTestId("shell-user-menu");
      await menu.waitFor();
      // The account menu holds no navigation since the 2026-12 redesign: settings is the rail's gear.
      for (const id of ["nav-hosts", "nav-settings", "nav-access", "desktop-menu-backup", "desktop-menu-data", "desktop-menu-updates", "shell-user-settings", "shell-user-sessions"]) assert.equal(await menu.getByTestId(id).count(), 0);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await gear.click();
    }
    await page.getByTestId("settings-dialog").waitFor();
    assert.equal(new URL(page.url()).pathname, start.path);
  }
  await open();
  const frame = page.getByTestId("settings-dialog");
  /** Opens a tab. On a phone an open tab hides the list, so this goes back to the list first. */
  async function openTab(name) {
    const back = page.getByTestId("settings-back");
    if (await back.isVisible()) await back.click();
    await page.getByTestId(`settings-tab-${name}`).click();
  }
  async function geometry() {
    // ⚠ ON A PHONE THE DIALOG IS FULL SCREEN, LIST THEN CONTENT (2026-12 redesign): the tab list is
    // a page of its own and a tab's content replaces it. There is no left column to measure there,
    // so the list is checked to span the screen, and the content is measured once a tab is open.
    const phone = await page.evaluate(() => innerWidth < 900);
    if (phone && (await frame.getAttribute("data-pdmux-settings-view")) === "list") {
      const list = await frame.locator('[role="tablist"]').first().boundingBox();
      const width = await page.evaluate(() => innerWidth);
      assert.ok(list && list.width >= width - 64, "The phone's tab list spans the screen");
      await page.getByTestId("settings-tab-general").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="settings-dialog"]')?.getAttribute("data-pdmux-settings-view") === "tab");
    }
    const result = await frame.evaluate(node => {
      const rect = selector => node.querySelector(selector)?.getBoundingClientRect().toJSON();
      return { bounds: node.getBoundingClientRect().toJSON(), nav: rect('[role="tablist"]'), body: rect('[data-testid^="settings-content-"][data-state="active"]'), footer: rect('[data-testid="settings-footer"]'), close: rect('[data-testid="settings-close"]'), buttons: [...node.querySelectorAll('[data-testid="settings-footer"] button')].map(button => button.getBoundingClientRect().toJSON()), viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio }, documentWidth: document.documentElement.scrollWidth };
    });
    if (phone) {
      // The open tab owns the screen: its content is the full width, and the list is not drawn.
      assert.ok(result.body && result.body.width >= result.viewport.width - 64 && result.body.height > 150, "A phone's tab content takes the screen");
      assert.ok(!result.nav || result.nav.width === 0, "A phone's tab list is not beside the content");
    } else {
      assert.ok(result.nav && result.body && result.nav.right <= result.body.x && result.body.width >= 190 && result.body.height > 150, "Left tabs leave usable content");
    }
    assert.ok(result.bounds.x >= 0 && result.bounds.y >= 0 && result.bounds.right <= result.viewport.width + 1 && result.bounds.bottom <= result.viewport.height + 1);
    assert.ok(result.footer.bottom <= result.bounds.bottom + 1 && result.buttons.every(button => button.x >= result.bounds.x && button.right <= result.bounds.right && button.bottom <= result.bounds.bottom), "Footer actions fit inside the dialog");
    assert.equal(await frame.getByTestId("open-dashboard").count(), 0);
    assert.ok(result.documentWidth <= result.viewport.width + 1);
    return result;
  }
  const measurements = [{ tab: "general", ...await geometry() }];
  const footer = page.getByTestId("settings-footer");
  const previousStyle = await footer.getAttribute("style");
  try {
    // Negative control: recreate the primitive's old -mb-4 clipping regression.
    await footer.evaluate(node => { node.style.marginBottom = "-16px"; });
    await assert.rejects(geometry, /Footer actions fit/);
  } finally { await footer.evaluate((node, value) => { if (value === null) node.removeAttribute("style"); else node.setAttribute("style", value); }, previousStyle); }

  await openTab("terminal");
  const size = page.getByTestId("terminal-font-size");
  await size.waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="terminal-font-size"]').disabled);
  const fontControls = await page.getByTestId("terminal-settings-form").evaluate(node => {
    const rect = id => node.querySelector(`[data-testid="${id}"]`).getBoundingClientRect().toJSON();
    return { font: rect("terminal-font"), size: rect("terminal-font-size") };
  });
  assert.equal(fontControls.font.height, fontControls.size.height, "Font select and size input have equal heights");
  if (fontControls.font.x !== fontControls.size.x) assert.ok(Math.abs(fontControls.font.y - fontControls.size.y) <= 1, "Font select and size input align despite the help button");
  const initial = await size.inputValue();
  const changed = initial === "18" ? "19" : "18";
  await size.fill(changed);
  assert.equal(await page.getByTestId("settings-save").isEnabled(), true);
  await openTab("general");
  await openTab("terminal");
  assert.equal(await size.inputValue(), changed, "Switching tabs preserves unsaved input");
  await size.fill("99");
  assert.equal(await page.getByTestId("settings-save").isDisabled(), true);
  assert.equal(await page.getByTestId("settings-ok").count(), 0, "Save is the only primary action (2026-12 redesign)");
  await page.getByTestId("settings-cancel").click();
  await frame.waitFor({ state: "hidden" });
  await open(); await openTab("terminal");
  assert.equal(await size.inputValue(), initial, "Cancel discards unsaved changes");
  await page.screenshot({ path: join(directory, "terminal-draft.png"), scale: "css" });
  await size.fill(changed); await page.getByTestId("settings-save").click();
  // Save writes every draft and closes the window (2026-12 redesign; there is no separate OK).
  await frame.waitFor({ state: "hidden" });
  await open(); await openTab("terminal");
  assert.equal(await size.inputValue(), changed, "Saved changes survive reopening");
  await size.fill(initial); await page.getByTestId("settings-save").click();
  await frame.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.querySelector('[data-testid="dashboard-shell"]')?.__settingsProbe), "preserved", "Settings never remounts the dashboard");
  assert.equal(await page.getByTestId("dashboard-shell").getAttribute("data-sidebar"), start.sidebar);
  await open();
  // General applies at once (2026-12 redesign): no Save, a note, and Close only.
  assert.equal(await page.getByTestId("settings-save").count(), 0, "General has no Save");
  await page.getByTestId("settings-immediate").waitFor();
  const theme = page.getByTestId("settings-theme");
  const originalTheme = (await theme.innerText()).trim();
  const wasDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  await theme.click();
  await page.getByRole("option").nth(wasDark ? 0 : 1).click();
  await page.waitForFunction(wasDark => document.documentElement.classList.contains("dark") !== wasDark, wasDark);
  assert.equal(await frame.isVisible(), true, "Picking a theme keeps the window open");
  await theme.click(); await page.getByRole("option", { name: originalTheme, exact: true }).click();

  const language = page.getByTestId("settings-language");
  const originalLanguage = (await language.innerText()).trim();
  const originalLang = await page.evaluate(() => document.documentElement.lang);
  await language.click(); await page.getByRole("option").nth(originalLang === "ko" ? 0 : 1).click();
  await page.waitForFunction(original => document.documentElement.lang !== original, originalLang);
  await language.click(); await page.getByRole("option", { name: originalLanguage, exact: true }).click();
  await page.waitForFunction(original => document.documentElement.lang === original, originalLang);
  await page.getByTestId("settings-done").click(); await frame.waitFor({ state: "hidden" }); await open();

  // Mock only PUTs so a footer regression cannot change the shared development fleet.
  await openTab("fleet");
  await page.getByTestId("fleet-field-heartbeatSec").waitFor();
  const fleet = await page.evaluate(async () => (await fetch("/api/fleet/settings")).json());
  const writes = [];
  const mockSave = async route => {
    if (route.request().method() !== "PUT") return route.continue();
    const patch = route.request().postDataJSON(); writes.push(patch);
    await route.fulfill({ json: { ...fleet, ...patch } });
  };
  await page.route("**/api/fleet/settings", mockSave);
  try {
    const heartbeat = page.getByTestId("fleet-field-heartbeatSec");
    await heartbeat.fill(String(fleet.heartbeatSec === 31 ? 32 : 31));
    await page.getByTestId("settings-save").click();
    await frame.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ heartbeatSec: fleet.heartbeatSec === 31 ? 32 : 31 }]);
    await open(); await openTab("fleet");
    await page.getByTestId("fleet-field-heartbeatSec").waitFor();
    // Arming deletion still requires the original typed confirmation; canceling it
    // must unblock the parent footer without applying anything.
    if (fleet.staleHostRetentionDays === 0) {
      await page.getByTestId("fleet-tab-sweep").click();
      await page.getByTestId("fleet-field-staleHostRetentionDays").fill("30");
      await page.getByTestId("settings-save").click();
      const confirmation = page.getByTestId("fleet-sweep-confirm");
      await confirmation.waitFor();
      await confirmation.locator('[data-pdmux-popup-button="cancel"]').click();
      await confirmation.waitFor({ state: "hidden" });
      await page.waitForFunction(() => !document.querySelector('[data-testid="settings-close"]').disabled);
      assert.equal(writes.length, 1, "Canceling destructive confirmation sends no settings write");
    }
    await page.getByTestId("settings-cancel").click();
  } finally { await page.unroute("**/api/fleet/settings", mockSave); }
  await open();
  for (const name of ["general", "fleet", "access", ...(desktop ? ["connection", "advanced"] : []), "terminal"]) {
    const tab = name;
    await openTab(tab);
    const panel = page.getByTestId(`settings-content-${tab}`);
    await panel.waitFor();
    const content = { general: "desktop-general-settings", fleet: "fleet-settings-panel", access: "mcp-tokens", connection: "desktop-connection", advanced: "desktop-settings-data", terminal: "terminal-settings-form" }[tab];
    await panel.getByTestId(content).waitFor();
    if (tab === "fleet" && desktop) {
      assert.equal(await panel.getByTestId("settings-target-server").isDisabled(), true);
      assert.equal(await panel.getByTestId("cloudflare-integration").count(), 0);
    }
    if (tab === "fleet" && !desktop) {
      // [TC-PDVM-027] Integrating the modal must retain the incoming provider UI.
      await panel.getByTestId("fleet-tab-integrations").click();
      const providers = panel.getByTestId("vm-providers");
      await providers.waitFor();
      const bounds = await providers.boundingBox();
      assert.ok(bounds && bounds.width > 150 && bounds.height > 50, "VM providers remain usable inside modal settings");
    }
    for (const toast of await page.locator('[data-sonner-toast][data-visible="true"]').all()) {
      const box = await toast.boundingBox();
      const buttons = await frame.locator('[data-testid="settings-footer"] button').all();
      for (const button of buttons) {
        const action = await button.boundingBox();
        assert.ok(!box || !action || box.x >= action.x + action.width || box.x + box.width <= action.x || box.y >= action.y + action.height || box.y + box.height <= action.y, "Settings actions are not covered by notifications");
      }
    }
    measurements.push({ tab, ...await geometry() });
    await page.screenshot({ path: join(directory, `${tab}.png`), scale: "css" });
  }
  await page.getByTestId("settings-close").click();
  // An old settings address for hosts lands on the hosts page (2026-12 redesign) inside the shell.
  await page.evaluate(() => { const link = document.createElement("a"); link.href = "/?preferences=hosts"; link.dataset.testid = "legacy-settings-probe"; link.textContent = "Hosts"; document.body.append(link); });
  await page.getByTestId("legacy-settings-probe").click();
  await page.getByTestId("hosts-panel").waitFor();
  assert.equal(new URL(page.url()).pathname, "/hosts");
  assert.equal(await page.getByTestId("settings-dialog").count(), 0);
  await page.goBack();
  await page.waitForURL(url => url.pathname === start.path);
  await page.evaluate(() => document.querySelector('[data-testid="legacy-settings-probe"]')?.remove());
  assert.equal(await page.getByTestId("dashboard-shell").getAttribute("data-view"), start.view, "Saving settings preserves the mobile region");
  const result = { result: "passed", desktop, runtime: await page.evaluate(() => ({ userAgent: navigator.userAgent, platform: navigator.platform, dpr: devicePixelRatio })), origin: origin.startsWith("http://127.0.0.1") ? "isolated-local-runtime" : "local-development", cancelDiscards: true, saveSavesAndCloses: true, generalAppliesAtOnce: true, dashboardPreserved: true, mobileRegionPreserved: true, clippingNegativeControlRejected: true, measurements };
  await writeFile(join(directory, "result.json"), JSON.stringify(result, null, 2));
  return result;
}
