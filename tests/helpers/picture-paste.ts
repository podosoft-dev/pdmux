import { createHash } from "node:crypto";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { shell, type HostRow } from "./file-links";
import { ready } from "./pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "./pdmux-layout";
import { expect, workerSession } from "./pdmux-test";
import { showPhoneView } from "./shell";

/**
 * A picture put into a terminal, on a real stack: what the host has at the end and what stands in the shell.
 *
 * ⚠ ONLY THIS WORKER'S SESSION IS TYPED INTO. The host's other sessions are people's.
 */

/** The worker's own session in one pane, at a shell's prompt, with every input frame of the page kept. */
export async function openOwnSession(page: Page, request: APIRequestContext, host: HostRow, saved: SavedLayout | null, phone: boolean): Promise<Locator> {
  await page.addInitScript(() => {
    const original = WebSocket.prototype.send;
    const seen: string[] = [];
    (window as unknown as { __pdmuxSent: string[] }).__pdmuxSent = seen;
    WebSocket.prototype.send = function patched(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
      if (typeof data === "string") seen.push(data);
      return original.call(this, data);
    };
  });
  const own = workerSession();
  const slot = host.terminal?.nativeSessions
    ? { id: "picture", hostId: host.id, kind: "new", session: own, backend: "native", intent: "ensure" }
    : { id: "picture", hostId: host.id, kind: "new", session: own };
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [slot], focusId: "picture", zoomId: phone ? null : "picture", filesOpen: false, dockOpen: false, sidebarOpen: false },
  });
  await ready(page, "/terminals");
  if (phone) await showPhoneView(page, "terminal");
  const surface = page.locator("[data-pdmux-pane='picture'] [data-pdmux-surface]");
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 30_000 });
  // A shell at its prompt: what is pasted before it reads its input would not be bracketed.
  await expect.poll(async () => (await surface.innerText()).replaceAll("\u00a0", " "), { timeout: 20_000 }).toMatch(/[$#%>]\s*$/m);
  return surface;
}

export async function inputs(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    ((window as unknown as { __pdmuxSent?: string[] }).__pdmuxSent ?? [])
      .map((raw) => JSON.parse(raw) as { type?: string; data?: string })
      .filter((frame) => frame.type === "input")
      .map((frame) => frame.data ?? ""),
  );
}

/** The text of the terminal without the line ends of its width. */
const flat = async (surface: Locator): Promise<string> => (await surface.innerText()).replaceAll("\u00a0", " ").replaceAll(/\s*\n\s*/g, "");

/**
 * One paste with a path and nothing else went to the session, the path stands in the shell's line and did not run, and
 * the host has a file of these bytes there. The file is removed at the end.
 */
export async function expectOnHost(page: Page, surface: Locator, before: number, bytes: Buffer, shot: string): Promise<void> {
  await expect.poll(async () => (await inputs(page)).length, { timeout: 20_000 }).toBeGreaterThan(before);
  const went = (await inputs(page)).slice(before);
  expect(went, "one paste, and no Enter after it").toHaveLength(1);
  const path = /^\u001b\[200~(\/\S+\/\.cache\/pdmux-images\/[\w.-]+\.(?:png|jpg|webp))\u001b\[201~$/.exec(went[0]!)?.[1];
  expect(path, "a path in the picture folder").toBeTruthy();
  await expect.poll(() => flat(surface), { timeout: 10_000 }).toContain(path!);
  await page.waitForTimeout(1500);
  // A shell that ran the line would say that the picture is no program.
  expect(await flat(surface)).not.toMatch(/ermission denied|cannot execute/);
  expect((await inputs(page)).slice(before)).toHaveLength(1);
  if (process.env.PDMUX_SHOTS) await page.screenshot({ path: `${process.env.PDMUX_SHOTS}/${shot}.png` });

  await surface.locator("textarea.xterm-helper-textarea").focus();
  await page.keyboard.press("Control+u");
  const sum = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  await shell(page, surface, `sha256sum ${path} | cut -c1-16; stat -c mode-%a ${path}; rm ${path}`);
  const screen = await flat(surface);
  expect(screen, "the same bytes on the host").toContain(sum);
  expect(screen).toContain("mode-600");
}

/** A picture no other test sends: the browser draws it, so that its bytes are a real PNG's. */
export async function drawPng(page: Page): Promise<Buffer> {
  const coded = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = `rgb(${crypto.getRandomValues(new Uint8Array(3)).join(" ")})`;
    pen.fillRect(0, 0, 64, 48);
    pen.fillStyle = `rgb(${crypto.getRandomValues(new Uint8Array(3)).join(" ")})`;
    pen.fillRect(8, 8, 24, 24);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  return Buffer.from(coded, "base64");
}

export { readLayout, writeLayout, type SavedLayout };
