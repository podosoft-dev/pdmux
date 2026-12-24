import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { serve } from "./server";

/** A VM provider that nobody confirmed for machines that receive credentials: what the page says, shows and sends. */
interface Words { vm: { settings: { unconfirmed: string; form: { confirm: string } }; error: Record<string, string> } }
const words = (lang: string): Words => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;
const FINGERPRINT = Array.from({ length: 32 }, () => "3A").join(":");
const provider = (confirmed: boolean, settingsKey: string, enrollUrl: string | null) => ({
  id: "p1", kind: "proxmox", name: "lab-cluster", baseUrl: "https://pve.example.com:8006", tokenId: "pdmux@pve!vm-provider", caFingerprint: FINGERPRINT,
  defaults: { node: null, template: { node: "node-1", vmid: 9001 }, storage: null, pool: null, vmidMin: 9100, vmidMax: 9199, cores: 4, memoryMb: 8192, diskGb: 60, fullClone: false },
  sleepRequiresTag: null, backupBeforeSleep: null, enrollUrl, lastTestedAt: "2026-12-18T01:00:00Z", lastErrorCode: null, machineCount: 2, confirmed, settingsKey,
});

for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDHOST-122] shows the addresses that a save confirms, and sends what it showed, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      let stored = provider(false, "1".repeat(64), "https://changed.example.net");
      const sent: Record<string, unknown>[] = [];
      await serve(page);
      await page.route("**/api/vm/providers", (route) => route.fulfill({ json: [stored] }));
      await page.route("**/api/vm/providers/p1", (route) => {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        sent.push(body);
        if (sent.length === 1) {
          // Somebody wrote between the opening and the save.
          stored = provider(false, "2".repeat(64), "https://again.example.net");
          return route.fulfill({ status: 409, json: { success: false, error: { code: "VM_PROVIDER_CHANGED", message: "x", statusCode: 409 } } });
        }
        stored = provider(true, "3".repeat(64), "https://again.example.net");
        return route.fulfill({ json: stored });
      });
      await page.goto(`/?part=providers&lang=${lang}`);
      const { settings, error } = words(lang).vm;
      const note = page.getByTestId("vm-provider-unconfirmed");
      await expect(note).toHaveText(settings.unconfirmed);

      await page.getByTestId("vm-provider-edit").click();
      const box = page.getByTestId("vm-p-confirm");
      await expect(box).toContainText(settings.form.confirm);
      await expect(box).toBeInViewport({ ratio: 1 });
      const shows = (id: string) => page.getByTestId(`vm-p-confirm-${id}`);
      await expect(shows("url")).toHaveText("https://pve.example.com:8006");
      await expect(shows("token")).toHaveText("pdmux@pve!vm-provider");
      await expect(shows("ca")).toHaveText(FINGERPRINT);
      await expect(shows("template")).toHaveText("node-1 · 9001");
      await expect(shows("enroll")).toHaveText("https://changed.example.net");
      expect(await box.evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `vm-confirm-${size}-${lang}.png`) });
      }
      // It follows the fields, and an empty one means this server.
      await page.getByTestId("vm-p-url").fill("https://pve2.example.com:8006");
      await expect(shows("url")).toHaveText("https://pve2.example.com:8006");
      // Another address needs its secret again.
      await page.getByTestId("vm-p-token-secret").fill("again");
      await page.getByTestId("vm-p-advanced-toggle").click();
      await page.getByTestId("vm-p-enroll-url").fill("");
      await expect(shows("enroll")).toHaveText(new URL(page.url()).origin);

      await page.getByTestId("vm-p-save").click();
      await expect(page.getByText(error.VM_PROVIDER_CHANGED!)).toBeVisible();
      expect(sent[0]).toMatchObject({ confirms: "1".repeat(64), baseUrl: "https://pve2.example.com:8006", tokenSecret: "again", enrollUrl: null });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("vm-provider-form")).toBeHidden();
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `vm-unconfirmed-${size}-${lang}.png`) });
      await page.getByTestId("vm-provider-edit").click();
      await expect(shows("enroll")).toHaveText("https://again.example.net");
      await page.getByTestId("vm-p-save").click();
      await expect(note).toHaveCount(0);
      expect(sent[1]).toMatchObject({ confirms: "2".repeat(64) });

      // Confirmed: nothing more is said, and a save still says what it was shown.
      await page.getByTestId("vm-provider-edit").click();
      await expect(page.getByTestId("vm-p-url")).toBeVisible();
      await expect(box).toHaveCount(0);
    });
  }
}
