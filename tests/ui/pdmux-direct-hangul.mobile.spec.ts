import type { APIRequestContext, Page } from "@playwright/test";
import recordings from "../../packages/ui/test/fixtures/iphone-korean-typing.json" with { type: "json" };
import { playPhone, type PhoneRow } from "../../packages/ui/test/fixtures/phone-keyboard";
import { filesHost, type HostRow } from "../helpers/file-links";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { showPhoneView } from "../helpers/shell";

/**
 * Korean typed straight into a terminal from a phone, as far as the shell's own output.
 *
 * The keys are a real iPhone's, played back from its recording: no headless engine has that
 * keyboard. What the adapter does with every recording is decided offline, in
 * `packages/ui/test/terminal-direct-hangul.test.ts`; this is the one claim that needs a host.
 *
 * ⚠ ONLY THIS WORKER'S SESSION IS TYPED INTO. The host's other sessions are people's.
 */

/** The recording's keys, in the field that has the keyboard. */
async function phoneTypes(page: Page, name: "basic" | "moving"): Promise<void> {
  const odd = await page.evaluate(
    ([source, rows]) => {
      const play = new Function(`return (${source})`)() as typeof playPhone;
      return play(document.activeElement as HTMLTextAreaElement, rows as PhoneRow[]);
    },
    [playPhone.toString(), recordings[name]] as const,
  );
  expect(odd, "the field kept step with the recording").toEqual([]);
}

/** Types a command around the recorded words, with a Latin keyboard for the rest, and reads what the shell printed. */
async function echoes(page: Page, pane: string, name: "basic" | "moving", words: string): Promise<void> {
  const surface = page.locator(`[data-pdmux-pane='${pane}'] [data-pdmux-surface]`);
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 30_000 });
  await surface.tap();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest("[data-pdmux-pane]")?.getAttribute("data-pdmux-pane") ?? ""), { timeout: 10_000 })
    .toBe(pane);
  // The shell adds the two numbers, so the answer cannot be the echo of the command itself.
  const stamp = Date.now() % 1_000_000;
  await page.keyboard.type(`echo "$((${stamp}+1)) `);
  await phoneTypes(page, name);
  await page.keyboard.type('."');
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await surface.innerText()).replaceAll("\u00a0", " "), { timeout: 15_000 }).toContain(`${stamp + 1} ${words}.`);
}

async function openPanes(page: Page, request: APIRequestContext, host: HostRow, saved: SavedLayout | null): Promise<void> {
  const own = workerSession();
  const slot = host.terminal?.nativeSessions
    ? { id: "hangul", hostId: host.id, kind: "new", session: own, backend: "native", intent: "ensure" }
    : { id: "hangul", hostId: host.id, kind: "new", session: own };
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [slot], focusId: null, zoomId: null, filesOpen: false, dockOpen: false, sidebarOpen: false },
  });
  await ready(page, "/terminals");
}

test.describe("Korean typed into a terminal", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ request }) => {
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    await page.close();
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-231] on a phone the shell prints the words that were typed", async ({ page, request }) => {
    const host = await filesHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();
    await openPanes(page, request, host, saved);
    await showPhoneView(page, "terminal");
    await echoes(page, "hangul", "basic", "한글 테스트");
    await echoes(page, "hangul", "moving", "안녕하세요 값이 없어요 닭은");
  });

  test("[TC-PDTERM-231] in a split of four on an unfolded phone it does too", async ({ page, request }) => {
    const host = await filesHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();
    await page.setViewportSize({ width: 890, height: 626 });
    await openPanes(page, request, host, saved);
    await expect(page.locator("[data-pdmux-grid] [data-pdmux-cell]")).toHaveCount(4);
    await echoes(page, "hangul", "moving", "안녕하세요 값이 없어요 닭은");
    await page.screenshot({ path: test.info().outputPath("split4.png") });
  });
});
