import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

/** Choosing a workspace in the desktop app's settings, when the app answers that the change failed. */
const LANGS = ["en", "ko"] as const;
const words = (lang: string) => (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { desktop: Record<string, string> }).desktop;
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
