import { filesHost } from "../helpers/file-links";
import { expect, test } from "../helpers/pdmux-test";
import { drawPng, expectOnHost, inputs, openOwnSession, readLayout, writeLayout, type SavedLayout } from "../helpers/picture-paste";

/**
 * A picture chosen in the pane's menu on a phone, as far as the host's disk and the shell's own line.
 *
 * Every way in, what is sent, the line while it goes up and what must not be pasted are decided offline, in
 * `packages/ui/test/terminal-picture.test.ts` and `apps/web/test/picture-paste-ui`. This is the claim that needs a host.
 */
test.describe("a picture into a terminal on a phone", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ request }) => {
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-298] a PNG from the menu's picker is on the host with the same bytes, and its path stands unsent", async ({ page, request }) => {
    const host = await filesHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();
    const surface = await openOwnSession(page, request, host, saved, true);
    const bytes = await drawPng(page);
    const before = (await inputs(page)).length;
    await page.locator("[data-pdmux-pane-more]").tap();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("[data-pdmux-add-picture]").tap()]);
    await chooser.setFiles([{ name: "IMG_0042.png", mimeType: "image/png", buffer: bytes }]);
    await expectOnHost(page, surface, before, bytes, "real-phone-picked");
  });
});
