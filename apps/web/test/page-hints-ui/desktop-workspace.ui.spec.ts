import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

/** Choosing a workspace in the desktop app's settings, when the app answers that the change failed. */
const LANGS = ["en", "ko"] as const;
const words = (lang: string) => (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { desktop: Record<string, string> }).desktop;
const SERVICE = { id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a01", label: "web", port: 5173, probe: "http", path: "/", urlTemplate: null, sortOrder: 0, enabled: true };
const HOST = { label: "build-box", address: null, description: null, tags: ["desk"], sortOrder: 0, enabled: true, services: [SERVICE], roots: [] };
const LONG = `The machine below the desk, with ${"a_very_long_word_".repeat(8)} in its description`;
const ORGANIZATION = { id: "org-2", name: "Payments" };

/** The window's bridge refuses as often as `refusals` says, and then the server is in the workspace asked for. */
async function open(page: Page, lang: string, refusals: number, dark = false, arrives = false): Promise<void> {
  let scopeId = "personal:u1";
  await serve(page);
  await page.route("**/api/desktop/status", (route) => route.fulfill({ json: {
    local: true, signedIn: true, connected: true, bridgeConnected: true, serverUrl: "https://server.example.test", userId: "u1", scopeId, organizations: [ORGANIZATION], lastSync: null, error: null, conflicts: [],
  } }));
  await page.route("**/api/desktop/agents", (route) => route.fulfill({ json: { version: "0.1.0", artifacts: [] } }));
  let asked = 0;
  await page.exposeFunction("chooseWorkspace", (id: string | null) => {
    asked += 1;
    if (asked <= refusals) {
      // The server moved, and was lost before it could say so: the app connects again by itself.
      if (arrives) setTimeout(() => { scopeId = id ?? "personal:u1"; }, 1_000);
      throw new Error("The server is in another workspace");
    }
    scopeId = id ?? "personal:u1";
  });
  await page.addInitScript(() => {
    const workspace = (id: string | null): Promise<unknown> => (window as unknown as { chooseWorkspace: (id: string | null) => Promise<unknown> }).chooseWorkspace(id);
    // The app draws this computer's own card above the connection: it puts the control that much lower.
    Object.assign(window, { pdmuxDesktop: { connection: { workspace }, localAgent: { status: () => Promise.resolve({ phase: "ready" }) } } });
  });
  await page.goto(`/?part=settings&tab=connection&desktop&lang=${lang}${dark ? "&dark" : ""}`);
  await expect(page.locator("#desktop-workspace")).toHaveText(words(lang).personal!);
}
const choose = async (page: Page): Promise<void> => {
  await page.locator("#desktop-workspace").click();
  await page.getByRole("option", { name: ORGANIZATION.name }).click();
};

for (const lang of LANGS) {
  for (const theme of ["light", "dark"] as const) {
    test(`[TC-PDDESKTOP-105] a workspace change that failed says so, does not look switched, and can be chosen again (${lang}, ${theme})`, async ({ page }) => {
      const said = words(lang);
      await open(page, lang, 1, theme === "dark");
      await choose(page);
      const alert = page.getByTestId("desktop-connection").getByRole("alert");
      await expect(alert).toHaveText(said.actionFailed!);
      await expect(page.locator("#desktop-workspace")).toHaveText(said.personal!);
      await page.locator("#desktop-workspace").click();
      await expect(page.getByRole("option", { selected: true })).toHaveText(said.personal!);
      await page.keyboard.press("Escape");
      await choose(page);
      await expect(page.locator("#desktop-workspace")).toHaveText(ORGANIZATION.name);
      await expect(alert).toHaveCount(0);
    });
  }
}

/** The desktop window as it opens, a smaller one, its smallest, and a phone. */
for (const [width, height] of [[1440, 960], [1024, 768], [900, 640], [390, 844]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`[TC-PDDESKTOP-105] the failure is seen under the control without scrolling (${width}x${height}, ${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, "ko", 1, theme === "dark");
      await choose(page);
      const alert = page.getByTestId("desktop-connection").getByRole("alert");
      await expect(alert).toHaveText(words("ko").actionFailed!);
      await page.waitForTimeout(300);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `workspace-failed-${width}-${theme}.png`) });
      await expect(alert).toBeInViewport({ ratio: 1 });
      const control = (await page.locator("#desktop-workspace").boundingBox())!;
      const line = (await alert.boundingBox())!;
      expect(line.y - (control.y + control.height)).toBeGreaterThanOrEqual(0);
      expect(line.y - (control.y + control.height)).toBeLessThan(16);
      await expect(page.locator("#desktop-workspace")).toHaveAttribute("aria-describedby", (await alert.getAttribute("id"))!);
    });
  }
}

for (const lang of LANGS) {
  for (const theme of ["light", "dark"] as const) {
    test(`[TC-PDDESKTOP-103] a pane of a computer that is not shared here is named, opens nothing and offers no retry (${lang}, ${theme})`, async ({ page }) => {
      const said = (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { pdmux: { pane: Record<string, string> } }).pdmux.pane;
      await serve(page);
      await page.goto(`/?part=unshared-pane&lang=${lang}${theme === "dark" ? "&dark" : ""}`);
      const pane = page.getByTestId("unshared-pane");
      await page.waitForTimeout(500);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `unshared-pane-${lang}-${theme}.png`) });
      await expect(pane.getByTestId("vm-veil")).toHaveText(said.unshared!);
      await expect(pane).toContainText(said.unsharedHost!);
      expect(await pane.innerText()).not.toContain("host:");
      expect(await page.evaluate(() => (window as unknown as { surfaces?: number }).surfaces ?? 0)).toBe(0);
      await expect(pane.locator("[data-pdmux-history], [data-pdmux-chat]")).toHaveCount(0);
      await pane.locator("[data-pdmux-pane-more]").first().click();
      await expect(page.locator("[data-pdmux-close]")).toBeVisible();
      await expect(page.locator("[data-pdmux-detach], [data-pdmux-history], [data-pdmux-terminate], [data-pdmux-scrollback], [data-pdmux-automation-switch]")).toHaveCount(0);
    });
  }
}

test("[TC-PDDESKTOP-105] the failure is no longer said once the app reached the chosen workspace by itself", async ({ page }) => {
  await open(page, "en", 1, false, true);
  await choose(page);
  const alert = page.getByTestId("desktop-connection").getByRole("alert");
  await expect(alert).toHaveText(words("en").actionFailed!);
  await expect(page.locator("#desktop-workspace")).toHaveText(ORGANIZATION.name, { timeout: 15_000 });
  await expect(alert).toHaveCount(0);
});

for (const lang of LANGS) {
  for (const [name, width, theme] of [["wide", 1440, "light"], ["phone", 390, "dark"]] as const) {
    test(`[TC-PDDESKTOP-114] [TC-PDDESKTOP-117] the connection is told in names and in the page's own time, never in ids (${lang}, ${name})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const said = words(lang);
      const key = "host:0f0e0d0c-1111-4222-8333-444455556666:9a9b9c9d-1111-4222-8333-444455556666";
      const change = (kind: string, value: Record<string, unknown>) => ({ key: kind, kind, origin: "personal", value, base: null });
      const conflicts = [
        { key, label: "build-box", local: change("host", HOST), server: change("host", { ...HOST, label: "build-box-2", description: LONG, services: [{ ...SERVICE, port: 5174 }] }), serverHash: "1" },
        { key: `widgets:${key}`, label: "build-box", local: change("widgets", { hostKey: key, widgets: { links: true } }), server: change("widgets", { hostKey: key, widgets: {} }), serverHash: "2" },
        { key: "appearance", local: change("appearance", { theme: "dark", locale: "en" }), server: change("appearance", { theme: "light", locale: "en" }), serverHash: "3" },
      ];
      let scopeId = "personal:0a0b0c0d";
      const lastSync = "2027-01-02T09:44:45.093Z";
      await serve(page);
      await page.route("**/api/desktop/status", (route) => route.fulfill({ json: {
        local: true, signedIn: true, connected: true, bridgeConnected: true, serverUrl: "https://server.example.test", userId: "0a0b0c0d", scopeId, organizations: [ORGANIZATION], lastSync, error: null, conflicts,
      } }));
      await page.route("**/api/desktop/agents", (route) => route.fulfill({ json: { version: "0.1.0", artifacts: [] } }));
      await page.goto(`/?part=settings&tab=connection&desktop&lang=${lang}${theme === "dark" ? "&dark" : ""}`);
      const card = page.getByTestId("desktop-connection");
      await expect(card).toContainText(`https://server.example.test · ${said.personal!}`);
      const shown = await page.evaluate(([value, locale]) => new Date(value!).toLocaleString(locale), [lastSync, lang]);
      await expect(card).toContainText(`${said.lastSync!}: ${shown}`);
      await expect(card.getByRole("row").filter({ hasText: "build-box" })).toHaveCount(2);
      await expect(card.getByRole("row").filter({ hasText: said.conflictAppearance! })).toHaveCount(1);
      for (const raw of ["personal:", "0a0b0c0d", "host:", "widgets:", lastSync]) expect(await card.innerText()).not.toContain(raw);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `connection-names-${lang}-${name}.png`) });
      await card.getByRole("row").filter({ hasText: "build-box" }).last().getByRole("button").click();
      await expect(page.getByRole("dialog").last()).toContainText("build-box · ");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("desktop-conflict-fields")).toHaveCount(0);
      // The dialog: only what differs, side by side, in words.
      await card.getByRole("row").filter({ hasText: "build-box" }).first().getByRole("button").click();
      const dialog = page.getByRole("dialog").last(), fields = dialog.getByTestId("desktop-conflict-fields");
      await expect(fields.getByRole("heading")).toHaveCount(3);
      await expect(fields).toContainText("web · 5174 · http · /");
      for (const raw of [key, SERVICE.id, "sortOrder", "probe", "{", "null"]) expect(await dialog.innerText()).not.toContain(raw);
      // Both values of a field are on one line, each in its own half, and a long one is not cut off.
      const box = await fields.evaluate((element) => ({
        cut: [...element.querySelectorAll("p")].filter((p) => p.scrollWidth > p.clientWidth + 1).length,
        rows: [...element.querySelectorAll("section")].map((section) => [...section.querySelectorAll("p")].map((p) => Math.round(p.getBoundingClientRect().top))),
        beyond: element.scrollWidth - element.clientWidth,
      }));
      expect([box.cut, box.beyond, box.rows.every(([mine, theirs]) => mine === theirs)]).toEqual([0, 0, true]);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `conflict-${lang}-${name}.png`) });
      await page.keyboard.press("Escape");
      // A workspace the server did not name is left out, not shown by its number.
      scopeId = "org-9";
      await expect(card).not.toContainText(`https://server.example.test · ${said.personal!}`, { timeout: 15_000 });
      expect(await card.innerText()).not.toContain("org-9");
      scopeId = ORGANIZATION.id;
      await expect(card).toContainText(`https://server.example.test · ${ORGANIZATION.name}`, { timeout: 15_000 });
    });
  }
}
