import { expect, test, type Page } from "@playwright/test";
import type { HostState } from "./shell.svelte";

const report = (page: Page, detail: HostState) => page.evaluate((data) => {
  window.dispatchEvent(new CustomEvent("host-state", { detail: data }));
}, detail);

for (const lang of ["ko", "en"]) {
  test(`[TC-PDHOST-135] [TC-PDHOST-136] the list follows the foreground and keeps the status separate (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 340, height: 680 });
    await page.goto(`/?part=list&lang=${lang}${lang === "ko" ? "&dark" : ""}`);
    const host = page.locator("[data-pdmux-item=host] [data-identity]");
    const row = page.locator('[data-pdmux-session="checkout-api"]');
    const icon = row.locator("[data-identity]");
    await expect(host).toHaveAttribute("data-identity", "server");
    const base = { os: "linux", distributionId: "debian" };
    for (const program of ["bash", "zsh", "nu", "python", "go", "nvim", "claude", "codex", "opencode", "vim", "git", "ssh", "bash"]) {
      await report(page, { ...base, session: { shell: "bash", foregroundProgram: program === "bash" ? undefined : program } });
      await expect(icon).toHaveAttribute("data-identity", program);
      if (["bash", "zsh", "nu", "python", "go", "nvim", "opencode", "vim", "git"].includes(program)) {
        await expect.poll(() => icon.locator("img:visible").evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
    }
    await expect(host).toHaveAttribute("data-identity", "debian");
    await expect(page.getByTestId("reach-dot")).toBeVisible();
    expect((await host.boundingBox())?.width).toBe(18);
    const name = await row.locator("[data-pdmux-session-name]").boundingBox();
    const box = (await icon.boundingBox())!;
    expect(box.width).toBe(16);
    expect(box.x + box.width).toBeLessThanOrEqual(name!.x);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/sessions-${lang}.png` });
    await report(page, { ...base, iconMode: "preset", iconKey: "laptop", session: { shell: "fish", activity: { state: "waiting", profile: "claude", source: "process" } } });
    await expect(host).toHaveAttribute("data-identity", "laptop");
    await expect(page.getByTestId("session-list-attention").locator('[data-identity="claude"]')).toBeVisible();
    await report(page, { ...base, connected: false, session: { shell: "fish", foregroundProgram: "codex" } });
    await expect(icon).toHaveAttribute("data-identity", "terminal");
  });
}
