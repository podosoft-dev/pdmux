import { filesHost } from "../helpers/file-links";
import { expect, test } from "../helpers/pdmux-test";
import { expectOnHost, inputs, openOwnSession, readLayout, writeLayout, type SavedLayout } from "../helpers/picture-paste";

/**
 * A copied picture pasted into a terminal on a desktop, with the browser's own clipboard and its own paste, as far
 * as the host's disk and the shell's own line. The phone's half is `pdmux-picture-paste.mobile.spec.ts`.
 */
test.describe("a picture into a terminal on a desktop", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ request }) => {
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-297] a copied picture is on the host with the pasted bytes, and its path stands unsent", async ({ page, request }) => {
    const host = await filesHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();
    // What the browser hands over: it writes the clipboard's picture anew, so the bytes are not the copied ones.
    await page.addInitScript(() => {
      window.addEventListener("paste", (event) => {
        const picture = event.clipboardData?.files[0];
        if (!picture) return;
        const reader = new FileReader();
        reader.onload = () => ((window as unknown as { brought?: string }).brought = String(reader.result).split(",")[1]);
        reader.readAsDataURL(picture);
      }, true);
    });
    const surface = await openOwnSession(page, request, host, saved, false);
    await surface.locator(".xterm-screen").click();
    await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(60, 40);
      const pen = canvas.getContext("2d")!;
      pen.fillStyle = `rgb(${crypto.getRandomValues(new Uint8Array(3)).join(" ")})`;
      pen.fillRect(0, 0, 60, 40);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": await canvas.convertToBlob({ type: "image/png" }) })]);
    });
    const before = (await inputs(page)).length;
    // "Paste" in the browser's own menu, as the command behind it. Ctrl+Shift+V is "paste without formatting", for which
    // Chromium hands a page no picture, and Ctrl+V is the shell's own key.
    const keys = await page.context().newCDPSession(page);
    await keys.send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: ["paste"] });
    await expect.poll(() => page.evaluate(() => (window as unknown as { brought?: string }).brought ?? "")).not.toBe("");
    const bytes = Buffer.from(await page.evaluate(() => (window as unknown as { brought: string }).brought), "base64");
    await expectOnHost(page, surface, before, bytes, "real-desktop-pasted");
  });
});
