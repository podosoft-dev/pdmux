import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { PROVIDER, serve } from "./server";

/** A stored secret stays with the address it was entered for: what the forms say and send once the address changes. */
interface Words { httpConnections: { edit: string; errors: Record<string, string>; dialog: Record<string, string> }; vm: { settings: { form: Record<string, string> } } }
const words = (lang: string): Words => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;
const connection = (baseUrl: string) => ({
  id: "c1", name: "issue-tracker", baseUrl, origin: new URL(baseUrl).origin, methods: ["GET", "POST"], headerNames: ["Authorization", "X-Organization-Id"], internal: false,
  kind: "http", deployment: null, siteUrl: null, createdAt: "2026-12-18T01:00:00Z", updatedAt: "2026-12-18T01:00:00Z",
});
/** Two self-signed certificates; their keys were never kept. */
const CA = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUPlmVZfR1AbRH5o8quOfr7aHBfcswCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQY2ExLmV4YW1wbGUudGVzdDAgFw0yNjEyMjQyMDM4NDdaGA8y
MTI2MTEzMDIwMzg0N1owGzEZMBcGA1UEAwwQY2ExLmV4YW1wbGUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABGYOdWlgv6una8oMH2+BocCHseVbwErLaD6s
A1JqV841gM6TLMyi0tn2HkE9abrEQAKEGNByXqwBesK9ZV07suOjUzBRMB0GA1Ud
DgQWBBTVxxdVCDlCCx9vMKK9eHDfNz0RVTAfBgNVHSMEGDAWgBTVxxdVCDlCCx9v
MKK9eHDfNz0RVTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCICW7
OGcK6dXgGO+crw0jM44kJ89/+6pX6miVWe1KahmhAiEA/kkPmuQHgXg31+iNKg8w
0rgMJepkqB/RykG0M9Hb3NA=
-----END CERTIFICATE-----`;
const OTHER_CA = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUVqkmJ4oU+PAY/bkKR3nCBsKpyZIwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQY2EyLmV4YW1wbGUudGVzdDAgFw0yNjEyMjQyMDM4NDdaGA8y
MTI2MTEzMDIwMzg0N1owGzEZMBcGA1UEAwwQY2EyLmV4YW1wbGUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABKRLPI2kmTBdZrWzRecqFJ2uJomykrhUsKH/
jwErb6wPOnQ6Q2bFpNAWqYcT9nrAU9LbsEa4a8S0dilSvp93UwujUzBRMB0GA1Ud
DgQWBBRqh+rhDlnSzqQi3s8RNQXoRXfcyDAfBgNVHSMEGDAWgBRqh+rhDlnSzqQi
3s8RNQXoRXfcyDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIEC0
oORDm9T3xl/wuBEmsGKvk98dKs4m6yhn6FBDAFMCAiEA1qhN29VolTBxlE1jqAyl
Mx6pmIpEqoNmDIs2QbKTI+U=
-----END CERTIFICATE-----`;
const HOME = "https://tracker.example.com/api/v2";
const AWAY = "https://tracker.elsewhere.example.net/api/v2";

for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDMCP-200] a changed address asks for the header values before it is saved, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const { dialog, errors, edit: edits } = words(lang).httpConnections;
      const sent: { baseUrl: string; headers: unknown }[] = [];
      let stored = connection(HOME);
      await serve(page);
      await page.route("**/api/http-connections", (route) => route.fulfill({ json: { connections: [stored] } }));
      await page.route("**/api/http-connections/c1", (route) => {
        const body = route.request().postDataJSON() as { baseUrl: string; headers: unknown };
        sent.push(body);
        if (sent.length === 1) {
          // Somebody else moved it between the opening and the save.
          stored = connection("https://tracker.example.org/api/v2");
          return route.fulfill({ status: 409, json: { success: false, error: { code: "CONNECTION_CHANGED", message: "x", statusCode: 409 } } });
        }
        stored = connection(body.baseUrl);
        return route.fulfill({ json: stored });
      });
      await page.goto(`/?part=settings&tab=httpConnections&lang=${lang}`);
      const edit = page.getByRole("button", { name: edits.replace("{name}", "issue-tracker"), exact: true });
      await edit.click();
      const url = page.locator("#http-connection-url");
      const asks = page.getByTestId("http-connection-headers-moved");
      const values = page.getByTestId("http-connection-header-row").locator("input[type=password]");
      const save = page.getByTestId("http-connection-save");
      await expect(url).toHaveValue(HOME);
      await expect(asks).toHaveCount(0);

      // The same address, written another way, keeps the values.
      await url.fill("https://TRACKER.example.com:443/api/v2/");
      await expect(asks).toHaveCount(0);

      await url.fill(AWAY);
      await expect(asks).toHaveText(dialog.headersMoved!);
      await expect(values.first()).toHaveAttribute("placeholder", dialog.headerAgain!);
      await save.click();
      // Nothing is sent; the first value to enter has the focus and is in view with the sentence that says why.
      expect(sent).toEqual([]);
      await expect(values.first()).toBeFocused();
      await expect(values.first()).toBeInViewport({ ratio: 1 });
      await expect(asks).toBeInViewport({ ratio: 1 });
      const form = page.locator("#http-connection-form");
      expect(await form.evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `connection-moved-${size}-${lang}.png`) });
      }

      await values.first().fill("Bearer again");
      await expect(asks).toBeVisible();
      await save.click();
      expect(sent).toEqual([]);
      await expect(values.nth(1)).toBeFocused();
      await values.nth(1).fill("42");
      await expect(asks).toHaveCount(0);
      await save.click();
      await expect(page.getByTestId("http-connection-failure")).toHaveText(errors.CONNECTION_CHANGED!);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ baseUrl: AWAY, headers: [{ name: "Authorization", value: "Bearer again" }, { name: "X-Organization-Id", value: "42" }] });

      // Opened again it shows what is stored now, and a header that is taken away needs no value.
      await page.getByTestId("http-connection-dialog-back").click();
      await edit.click();
      await expect(url).toHaveValue("https://tracker.example.org/api/v2");
      await url.fill(AWAY);
      await page.getByTestId("http-connection-header-row").getByRole("button").first().click();
      await page.getByTestId("http-connection-header-row").getByRole("button").first().click();
      await expect(asks).toHaveCount(0);
      await save.click();
      await expect(page.getByTestId("http-connection-dialog")).toHaveCount(0);
      expect(sent[1]).toMatchObject({ baseUrl: AWAY, headers: [] });
    });

    test(`[TC-PDMCP-532] the internal switch says why it is closed to a person who is no server administrator, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const { dialog, edit: edits } = words(lang).httpConnections;
      let answer: Record<string, unknown> = { connections: [connection(HOME), { ...connection("http://10.0.0.5:8080/api"), id: "c2", name: "inner", internal: true }], mayUseInternal: false };
      await serve(page);
      await page.route("**/api/http-connections", (route) => route.fulfill({ json: answer }));
      const open = async (name: string): Promise<void> => {
        await page.goto(`/?part=settings&tab=httpConnections&lang=${lang}`);
        await page.getByRole("button", { name: edits.replace("{name}", name), exact: true }).click();
        await page.getByTestId("http-connection-internal").scrollIntoViewIfNeeded();
      };
      const toggle = page.getByTestId("http-connection-internal");
      const why = page.getByTestId("http-connection-internal-closed");
      const hint = page.locator("#http-connection-internal-help");

      await open("issue-tracker");
      await expect(toggle).toBeDisabled();
      await expect(hint).toHaveText(dialog.internalClosed!);
      await why.scrollIntoViewIfNeeded();
      await expect(why).toBeInViewport({ ratio: 1 });
      expect(await page.locator("#http-connection-form").evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `internal-closed-${size}-${lang}.png`) });
      }

      // One that is internal can be switched off, and its address is said to be closed too.
      await open("inner");
      await expect(toggle).toBeChecked();
      await expect(why).toBeVisible();
      await expect(hint).toContainText(dialog.internalHint!);
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await expect(toggle).toBeEnabled();

      // A server administrator reads no reason, and neither does the reader of a server that does not say.
      for (const said of [{ mayUseInternal: true }, {}]) {
        answer = { connections: [connection(HOME)], ...said };
        await open("issue-tracker");
        await expect(toggle).toBeEnabled();
        await expect(hint).toHaveText(dialog.internalHint!);
      }
    });

    test(`[TC-PDMCP-202] a provider's changed address asks for the token secret before it is saved, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const sent: unknown[] = [];
      await serve(page);
      await page.route("**/api/vm/providers/p1", (route) => {
        sent.push(route.request().postDataJSON());
        return route.fulfill({ json: { name: "lab-cluster" } });
      });
      await page.goto(`/?part=providers&lang=${lang}`);
      await page.getByTestId("vm-provider-edit").click();
      const url = page.getByTestId("vm-p-url");
      const asks = page.getByTestId("vm-p-token-secret-moved");
      const save = page.getByTestId("vm-p-save");
      await expect(save).toBeEnabled();
      await url.fill("https://PVE.example.com:8006/");
      await expect(asks).toHaveCount(0);
      await expect(save).toBeEnabled();

      await url.fill("https://pve2.example.com:8006");
      await expect(asks).toHaveText(words(lang).vm.settings.form.tokenSecretMoved!);
      await expect(asks).toBeInViewport({ ratio: 1 });
      await expect(save).toBeDisabled();
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `provider-moved-${size}-${lang}.png`) });
      }
      await page.getByTestId("vm-p-token-secret").fill("again");
      await expect(asks).toHaveCount(0);
      await save.click();
      await expect(page.getByTestId("vm-provider-form")).toBeHidden();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ baseUrl: "https://pve2.example.com:8006", tokenSecret: "again" });
    });

    test(`[TC-PDMCP-343] a provider's changed CA asks for the token secret before it is saved, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const { form } = words(lang).vm.settings;
      const sent: unknown[] = [];
      await serve(page);
      await page.route("**/api/vm/providers", (route) => route.fulfill({ json: [{ ...PROVIDER, caFingerprint: new X509Certificate(CA).fingerprint256 }] }));
      await page.route("**/api/vm/providers/p1", (route) => {
        sent.push(route.request().postDataJSON());
        return route.fulfill({ json: { name: "lab-cluster" } });
      });
      await page.goto(`/?part=providers&lang=${lang}`);
      await page.getByTestId("vm-provider-edit").click();
      await page.getByTestId("vm-p-optional").getByRole("button").first().click();
      const ca = page.getByTestId("vm-p-ca");
      const [asks, beside] = [page.getByTestId("vm-p-token-secret-moved"), page.getByTestId("vm-p-ca-changed")];
      const save = page.getByTestId("vm-p-save");
      // The stored one pasted again keeps the secret; one more behind it does not.
      await ca.fill(`${CA}\n`);
      await expect(asks).toHaveCount(0);
      await expect(save).toBeEnabled();
      await ca.fill(`${CA}\n${OTHER_CA}`);
      await expect(save).toBeDisabled();
      await ca.fill("");
      await expect(save).toBeEnabled();

      await ca.fill(OTHER_CA);
      await expect(asks).toHaveText(form.tokenSecretCaChanged!);
      await expect(beside).toHaveText(form.tokenSecretCaChanged!);
      await beside.evaluate((line) => line.scrollIntoView({ block: "center" }));
      await expect(beside).toBeInViewport({ ratio: 1 });
      await expect(save).toBeDisabled();
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `provider-ca-${size}-${lang}.png`) });
      }
      await page.getByTestId("vm-p-token-secret").fill("again");
      await expect(asks).toHaveCount(0);
      await expect(beside).toHaveCount(0);
      await save.click();
      await expect(page.getByTestId("vm-provider-form")).toBeHidden();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ caCertificate: OTHER_CA, tokenSecret: "again" });
    });
  }
}
