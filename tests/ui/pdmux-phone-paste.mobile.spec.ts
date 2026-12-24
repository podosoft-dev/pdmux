import { filesHost } from "../helpers/file-links";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { showPhoneView } from "../helpers/shell";

/**
 * Pasting the phone's clipboard into a terminal with the key row's Paste key, as far as the shell's
 * own input line.
 *
 * Who may read the clipboard at which moment of a touch, the panel for a browser that does not let
 * a page read it, and everything that must not be pasted are decided offline, in
 * `packages/ui/test/terminal-paste.test.ts` and `packages/ui/test/geometry/phone-paste.spec.ts`.
 * This is the one claim that needs a host: several lines arrive in a program as text, and none runs.
 *
 * ⚠ ONLY THIS WORKER'S SESSION IS PASTED INTO. The host's other sessions are people's.
 */
test.describe("pasting into a terminal on a phone", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ request }) => {
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-291] three lines stand in the shell's input line and none of them runs", async ({ page, request }) => {
    const host = await filesHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();

    await page.addInitScript(() => {
      const original = WebSocket.prototype.send;
      const seen: string[] = [];
      (window as unknown as { __pdmuxSent: string[] }).__pdmuxSent = seen;
      WebSocket.prototype.send = function patched(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string") seen.push(data);
        return original.call(this, data);
      };
    });
    const inputs = (): Promise<string[]> =>
      page.evaluate(() =>
        ((window as unknown as { __pdmuxSent?: string[] }).__pdmuxSent ?? [])
          .map((raw) => JSON.parse(raw) as { type?: string; data?: string })
          .filter((frame) => frame.type === "input")
          .map((frame) => frame.data ?? ""),
      );

    const own = workerSession();
    const slot = host.terminal?.nativeSessions
      ? { id: "paste", hostId: host.id, kind: "new", session: own, backend: "native", intent: "ensure" }
      : { id: "paste", hostId: host.id, kind: "new", session: own };
    await writeLayout(request, {
      name: saved?.name ?? "default",
      isDefault: true,
      payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [slot], focusId: null, zoomId: null, filesOpen: false, dockOpen: false, sidebarOpen: false },
    });
    await ready(page, "/terminals");
    await showPhoneView(page, "terminal");
    const surface = page.locator("[data-pdmux-pane='paste'] [data-pdmux-surface]");
    const screen = async (): Promise<string> => (await surface.innerText()).replaceAll("\u00a0", " ");
    await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 30_000 });
    // A shell at its prompt: what is pasted before it reads its input would not be bracketed.
    await expect.poll(screen, { timeout: 20_000 }).toMatch(/[$#%>]\s*$/m);

    // The shell adds the numbers, so a sum on the screen can only come from a line that ran.
    const stamp = 100_000 + (Date.now() % 800_000);
    const lines = [1, 2, 3].map((at) => `echo line${at} $((${stamp}+${at}))`);
    await page.evaluate((text) => navigator.clipboard.writeText(text), lines.join("\n"));
    const before = (await inputs()).length;
    await page.getByTestId("terminal-keys-cycle").tap();
    await page.getByTestId("terminal-key-paste").tap();

    // A long working directory can wrap the first expression across two xterm rows, and a prompt and first
    // line that fill the row exactly leave a space at its end that nobody typed (a 26-character prompt here).
    // A row can also wrap at a space that was typed, so compare the visible characters in order without any
    // spaces. The input frame below checks the exact text and line breaks.
    const visibleText = async (): Promise<string> => (await screen()).replace(/\s+/g, "");
    await expect.poll(visibleText, { timeout: 15_000 }).toContain(lines.join("").replaceAll(" ", ""));
    expect((await inputs()).slice(before), "one paste, its line ends inside it and no Enter after it").toEqual([`\u001b[200~${lines.join("\r")}\u001b[201~`]);
    await page.waitForTimeout(1500);
    for (const at of [1, 2, 3]) expect(await visibleText(), `line ${at} ran`).not.toContain(`line${at}${stamp + at}`);
    if (process.env.PDMUX_SHOTS) await page.screenshot({ path: `${process.env.PDMUX_SHOTS}/real-pasted.png` });

    // It was the shell's input all along: one Enter by the person runs the three.
    await page.getByTestId("terminal-keys-cycle").tap();
    await page.getByTestId("terminal-keys-cycle").tap();
    await page.getByTestId("terminal-key-enter").tap();
    for (const at of [1, 2, 3]) await expect.poll(visibleText, { timeout: 15_000 }).toContain(`line${at}${stamp + at}`);
  });
});
