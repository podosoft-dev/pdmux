import { expect, test } from "@playwright/test";
import adminEnglish from "../../src/lib/i18n/catalogs/admin-dashboard/en.json" with { type: "json" };
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json" with { type: "json" };
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { shot } from "../workflow-groups-ui/looks";

/** The stored SMTP password stays with the server it was entered for: what the window says and sends once that changes. */
for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  for (const [lang, words] of Object.entries({ en: { ...adminEnglish.settings, ...english.settings }, ko: { ...adminKorean.settings, ...korean.settings } })) {
    test(`[TC-PDMCP-203] a changed mail server asks for the password before it is saved, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const sent: { smtp: Record<string, unknown> }[] = [];
      const refusals = ["SMTP_PASSWORD_REQUIRED", "SMTP_SETTINGS_CHANGED"];
      await page.route("**/api/**", (route) => {
        if (route.request().method() !== "PUT") return route.fulfill({ json: [] });
        sent.push(route.request().postDataJSON() as { smtp: Record<string, unknown> });
        const code = refusals.shift();
        return code ? route.fulfill({ status: 409, json: { success: false, error: { code, message: "x", statusCode: 409 } } }) : route.fulfill({ json: {} });
      });
      await page.goto(`/?part=settings&smtp=stored&lang=${lang}`);
      await page.getByRole("tab").nth(2).click();
      await page.getByRole("button", { name: words.smtpConfigure, exact: true }).click();
      const dialog = page.getByRole("dialog");
      const [host, port, user, pass] = [dialog.locator("#smtp-host"), dialog.locator("#smtp-port"), dialog.locator("#smtp-user"), dialog.locator("#smtp-pass")];
      const asks = page.getByTestId("smtp-pass-moved");
      const save = dialog.getByRole("button", { name: words.save, exact: true });
      await expect(pass).toHaveAttribute("placeholder", words.secretSet);

      // The same server in other letters keeps it, and one without a user name takes none.
      await host.fill("SMTP.example.com");
      await expect(asks).toHaveCount(0);
      await port.fill("2525");
      await expect(asks).toHaveText(words.smtpPassMoved);
      await user.fill("");
      await expect(asks).toHaveCount(0);
      await user.fill("ops");
      await port.fill("587");
      await expect(asks).toHaveCount(0);

      await host.fill("smtp.elsewhere.example.net");
      await expect(asks).toHaveText(words.smtpPassMoved);
      await expect(asks).toBeInViewport({ ratio: 1 });
      await expect(pass).toHaveAttribute("placeholder", "");
      await expect(save).toBeDisabled();
      await page.waitForTimeout(300);
      await shot(page, `smtp-moved-${size}-${lang}`);
      await pass.fill("again");
      await expect(asks).toHaveCount(0);

      // What the server refuses is said in the reader's language, and the window stays open.
      for (const said of [words.smtpPassMoved, words.smtpChanged]) {
        await save.click();
        await expect(page.locator("[data-sonner-toast]").filter({ hasText: said })).toBeVisible();
        await expect(dialog).toBeVisible();
      }
      await save.click();
      await expect(dialog).toBeHidden();
      expect(sent).toHaveLength(3);
      expect(sent[2]!.smtp).toMatchObject({ host: "smtp.elsewhere.example.net", port: 587, pass: "again" });
    });

    test(`[TC-PDMCP-341] turning TLS off asks for the password before it is saved, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const sent: { smtp: Record<string, unknown> }[] = [];
      await page.route("**/api/**", (route) => {
        if (route.request().method() === "PUT") sent.push(route.request().postDataJSON() as { smtp: Record<string, unknown> });
        return route.fulfill({ json: route.request().method() === "PUT" ? {} : [] });
      });
      await page.goto(`/?part=settings&smtp=tls&lang=${lang}`);
      await page.getByRole("tab").nth(2).click();
      await page.getByRole("button", { name: words.smtpConfigure, exact: true }).click();
      const dialog = page.getByRole("dialog");
      const tls = dialog.getByRole("switch", { name: words.smtpSecure, exact: true });
      const asks = page.getByTestId("smtp-pass-moved");
      const save = dialog.getByRole("button", { name: words.save, exact: true });
      await expect(tls).toBeChecked();
      await expect(asks).toHaveCount(0);
      await tls.click();
      await expect(asks).toHaveText(words.smtpPassMoved);
      await expect(asks).toBeInViewport({ ratio: 1 });
      await expect(save).toBeDisabled();
      await page.waitForTimeout(300);
      await shot(page, `smtp-tls-off-${size}-${lang}`);
      await tls.click();
      await expect(asks).toHaveCount(0);
      await expect(save).toBeEnabled();
      await tls.click();
      await dialog.locator("#smtp-pass").fill("again");
      await save.click();
      await expect(dialog).toBeHidden();
      expect(sent.map(({ smtp }) => [smtp.secure, smtp.pass])).toEqual([[false, "again"]]);
    });
  }
}
