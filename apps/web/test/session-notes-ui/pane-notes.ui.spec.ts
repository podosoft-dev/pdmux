import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { API, CART, left, serve } from "./server";

for (const [mode, width] of [["pane", 1440], ["phone", 320], ["standalone", 1024]] as const) {
  test.describe(mode, () => {
    test.use({ hasTouch: mode === "phone", viewport: { width, height: 760 } });
    test("[TC-PDCOORD-221] the pane menu opens its own notes without marking them read", async ({ page }) => {
      const server = await serve(page, [left("01:21", CART, API, "Check the build")]);
      const path = mode === "phone" ? "/?part=head&actions&lang=ko" : "/?part=pane&lang=en" + (mode === "standalone" ? "&standalone" : "");
      const more = page.locator("[data-pdmux-pane-more]");
      const notes = page.getByTestId("pane-menu-notes");
      await page.goto(path);
      await more.click();
      await expect(notes).toHaveAttribute("data-pdmux-notes-unread", "1");
      await expect(notes).toContainText("1");
      await expect(notes).toBeInViewport();
      if (mode === "phone") expect((await notes.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, mode + "-notes.png") });
      await notes.click();
      await expect(page.getByTestId("session-notes-session")).toHaveText(/checkout-api\s*build-01/);
      await expect(page.getByTestId("session-note")).toContainText("Check the build");
      await expect(page.getByTestId("session-notes-text")).toBeEditable();
      await page.goto(path + "&other");
      await more.click();
      await expect(notes).toHaveAttribute("data-pdmux-notes-unread", "0");
      await notes.click();
      await expect(page.getByTestId("session-notes-session")).toHaveText(/fix-42-coupon\s*build-01/);
      await expect(page.getByTestId("session-note")).toHaveCount(0);
      await page.goto(path + "&unnamed");
      await more.click();
      await expect(page.getByTestId("pane-actions-menu")).toBeVisible();
      await expect(notes).toHaveCount(0);
      expect(server.writes).toEqual([]);
    });
  });
}

for (const mode of ["pane", "phone", "standalone", "list"] as const) {
  test.describe(`Chat from ${mode}`, () => {
    test.use({ hasTouch: mode === "phone", viewport: { width: mode === "phone" ? 320 : 1280, height: 760 } });
    test("[TC-PDCOORD-229] opens only the chosen terminal's AI thread without sending input", async ({ page }) => {
      await serve(page, []);
      const item = {
        hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux", sessionKey: "$3", name: "checkout-api",
        hostLabel: "build-01", provider: "claude", id: "one", connected: true, state: "idle", updatedAt: new Date().toISOString(),
      };
      const writes: string[] = [];
      await page.route("**/api/conversations**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() !== "GET") writes.push(path);
        return route.fulfill({ json: path.endsWith("/one")
          ? { conversation: item, messages: [{ id: "reply", role: "assistant", text: "Build finished", createdAt: item.updatedAt }], next: null }
          : { conversations: [{ ...item, id: "two", sessionKey: "$5" }, item], retentionDays: 30, canManage: false } });
      });
      const list = mode === "list";
      await page.goto(mode === "phone" ? "/?part=head&actions&lang=ko" : list ? "/?part=list&lang=en" : "/?part=pane&lang=en" + (mode === "standalone" ? "&standalone" : ""));
      await page.locator(list ? '[data-pdmux-session-menu="checkout-api"]' : "[data-pdmux-pane-more]").first().click();
      await page.getByTestId(list ? "session-menu-chat" : "pane-menu-chat").click();
      const panel = page.getByTestId("session-chat-panel");
      await expect(panel).toContainText("Build finished");
      expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await expect(panel.locator("textarea")).toBeInViewport();
      expect(writes).toEqual([]);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, mode + "-chat.png") });
    });
  });
}
