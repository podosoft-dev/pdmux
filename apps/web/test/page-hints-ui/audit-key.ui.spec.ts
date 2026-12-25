import { expect, test } from "@playwright/test";
import { serve } from "./server";

/** The audit page's share log in a real browser: what a key did says which key. `SHOTS=<folder>` also keeps pictures. */
const LONG = "nightly-deployment-and-release-coordination-key-of-the-platform-t"; // 64 characters and one word
const row = (id: string, action: string, metadata: Record<string, unknown>) =>
  ({ id, action, actorId: "u1", actorName: "Robin Example", actorEmail: "robin@example.test", targetLabel: "build-01", ip: "203.0.113.7", createdAt: "2026-12-24T09:00:00.000Z", metadata });
const ROWS = [
  row("a1", "share.create", { shareId: "s1", apiKey: { id: "k1", name: LONG }, permission: { name: "teams:share" } }),
  row("a2", "share.revoke", { shareId: "s1", apiKey: { id: "k2", name: "deploy" }, permission: { name: "teams:share" } }),
  row("a3", "share.create", { shareId: "s2" }),
];

for (const [width, height] of [[390, 844], [1440, 900]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
    test("[TC-PDMCP-469] the share log shows the key that did it, a long name too, inside the page", async ({ page }) => {
      for (const lang of ["en", "ko"] as const) {
        await page.unrouteAll();
        await serve(page, { "GET /audit-logs": ROWS, "GET /audit-logs/actions": ["share.create", "share.revoke"] });
        await page.goto(`/?part=audit&lang=${lang}`);
        await expect(page.getByRole("table")).toContainText("build-01", { useInnerText: true });
        // A phone hides the actor column; the row's details have the key.
        if (width < 600) for (const each of await page.getByRole("button", { expanded: false }).filter({ has: page.locator("svg.lucide-chevron-right, svg.lucide-chevron-down") }).all()) await each.click();
        const names = width < 600 ? page.getByText(LONG, { exact: true }).locator("visible=true") : page.getByTestId("audit-key").filter({ hasText: LONG });
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/audit-${width}-${lang}.png`, fullPage: true });
        await expect(names).toHaveCount(1);
        if (width >= 600) await expect(page.getByTestId("audit-key")).toHaveCount(2);
        const box = await names.boundingBox();
        expect([box!.x >= 0, box!.x + box!.width <= width]).toEqual([true, true]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
    });
  });
}
