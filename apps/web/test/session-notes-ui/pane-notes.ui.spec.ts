import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { API, CART, left, serve } from "./server";

for (const [mode, width] of [["pane", 1440], ["phone", 320], ["standalone", 1024]] as const) {
  test.describe(mode, () => {
    test.use({ hasTouch: mode === "phone", viewport: { width, height: 760 } });
    test("[TC-PDCOORD-221] the pane menu opens its own session's chat without marking anything read", async ({ page }) => {
      const server = await serve(page, [left("01:21", CART, API, "Check the build")]);
      const path = mode === "phone" ? "/?part=head&actions&lang=ko" : "/?part=pane&lang=en" + (mode === "standalone" ? "&standalone" : "");
      const more = page.locator("[data-pdmux-pane-more]");
      const chat = page.getByTestId("pane-menu-chat");
      await page.goto(path);
      await more.click();
      await expect(chat).toHaveAttribute("data-pdmux-chat-unread", "1");
      await expect(chat).toContainText("1");
      await expect(chat).toBeInViewport();
      if (mode === "phone") expect((await chat.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, mode + "-chat-item.png") });
      await chat.click();
      await expect(page.getByTestId("chat-target")).toHaveText(/\$3 checkout-api build-01/);
      await page.goto(path + "&other");
      await more.click();
      await expect(chat).toHaveAttribute("data-pdmux-chat-unread", "0");
      await chat.click();
      await expect(page.getByTestId("chat-target")).toHaveText(/\$5 fix-42-coupon build-01/);
      await page.goto(path + "&unnamed");
      await more.click();
      await expect(page.getByTestId("pane-actions-menu")).toBeVisible();
      await expect(chat).toHaveCount(0);
      expect(server.writes).toEqual([]);
    });
  });
}

for (const mode of ["pane", "phone", "standalone", "list"] as const) {
  test.describe(`Chat from ${mode}`, () => {
    test.use({ hasTouch: mode === "phone", viewport: { width: mode === "phone" ? 320 : 1280, height: 760 } });
    test("[TC-PDCOORD-229] opens only the chosen terminal's chat without sending input", async ({ page }) => {
      const server = await serve(page, []);
      const list = mode === "list";
      await page.goto(mode === "phone" ? "/?part=head&actions&lang=ko" : list ? "/?part=list&lang=en" : "/?part=pane&lang=en" + (mode === "standalone" ? "&standalone" : ""));
      await page.locator(list ? '[data-pdmux-session-menu="checkout-api"]' : "[data-pdmux-pane-more]").first().click();
      await page.getByTestId(list ? "session-menu-chat" : "pane-menu-chat").click();
      await expect(page.getByTestId("chat-target")).toHaveText(/\$3 checkout-api build-01/);
      expect(server.writes).toEqual([]);
    });
  });
}
