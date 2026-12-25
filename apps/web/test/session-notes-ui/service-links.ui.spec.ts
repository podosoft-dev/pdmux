import { expect, test } from "@playwright/test";
import { serve } from "./server";

/** A service's address is written by whoever may edit the host, and opened by whoever sees it. */
test("[TC-PDMCP-524] a host's menu opens a service at a web address and no other", async ({ page }) => {
  const services = [
    { id: "web", label: "Web", status: "up", text: "Web", url: "https://build-01.example.com/admin" },
    { id: "script", label: "Script", status: "up", text: "Script", url: "javascript:void(0)" },
    { id: "none", label: "None", status: "unknown", text: "None", url: "" },
  ];
  await serve(page, []);
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.assign(window, { opened, open: (url: string) => { opened.push(url); return null; } });
  });
  await page.goto(`/?part=list&services=${encodeURIComponent(JSON.stringify(services))}`);
  const items = page.getByTestId("host-menu-service");
  for (const { label } of services) {
    await page.locator("[data-pdmux-host-menu]").first().click();
    await expect(items).toHaveCount(3);
    const item = items.filter({ hasText: label });
    if (label === "Web") await expect(item).not.toHaveAttribute("data-disabled");
    else await expect(item).toHaveAttribute("data-disabled");
    await item.click({ force: true });
    await page.keyboard.press("Escape");
    await expect(items).toHaveCount(0);
  }
  expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual(["https://build-01.example.com/admin"]);
});
