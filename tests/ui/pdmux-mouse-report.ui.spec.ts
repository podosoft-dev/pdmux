import type { Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";

/**
 * A program that asks for the mouse without SGR reads one byte for each value of a report. From
 * column 96 on such a byte is no text. The program here prints the bytes it reads, on a real host.
 */
interface HostRow { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }

const SLOT = "mouse-report";
/** The bytes of a press and its release on row 5. */
const report = (column: number): string => [0, 3].map((button) => `1b5b4d${[button, column, 5].map((value) => (value + 32).toString(16).padStart(2, "0")).join("")}`).join("");

/** `told`: the panes this page heard take mouse reports. `keep` off takes the word out, as an older server does. */
async function relay(page: Page, keep: boolean): Promise<{ told: boolean[]; sent: Record<string, unknown>[] }> {
  const seen = { told: [] as boolean[], sent: [] as Record<string, unknown>[] };
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as Record<string, unknown>;
      if (frame.type === "ready") {
        seen.told.push(frame.mouse === true);
        if (!keep) delete frame.mouse;
      }
      socket.send(JSON.stringify(frame));
    });
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message)) as Record<string, unknown>;
      if (frame.type === "mouse" || frame.type === "input") seen.sent.push(frame);
      server.send(message);
    });
  });
  return seen;
}

const shown = async (page: Page): Promise<string> => (await page.locator("[data-pdmux-surface]").first().innerText()).replace(/\s+/g, " ");

/** Starts a program that prints the next `count` bytes it reads as hex, and says how wide its terminal is. */
async function start(page: Page, name: string, count: number): Promise<number> {
  await page.locator("[data-pdmux-surface] .xterm-rows").first().click();
  await page.keyboard.type(`clear; bash -c 'stty raw -echo; printf "\\033[?1000h${name}""=$(tput cols)="; dd bs=1 count=${count} 2>/dev/null | od -An -v -tx1 | tr -d " \\n"; printf "\\033[?1000l="; stty sane'`);
  await page.keyboard.press("Enter");
  const line = new RegExp(`${name}=(\\d+)=`);
  await expect.poll(() => shown(page), { timeout: 15_000 }).toMatch(line);
  return Number(line.exec(await shown(page))![1]);
}

async function click(page: Page, columns: number, column: number): Promise<void> {
  const screen = page.locator("[data-pdmux-surface] .xterm-screen").first();
  const box = (await screen.boundingBox())!;
  const rows = await page.locator("[data-pdmux-surface] .xterm-rows > div").count();
  await page.mouse.click(box.x + (box.width / columns) * (column - 0.5), box.y + (box.height / rows) * 4.5);
}

let saved: SavedLayout | null = null;
let host: HostRow | null = null;
test.use({ viewport: { width: 2400, height: 700 } });
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  host = hosts.find((row) => row.online && row.enabled && row.terminal?.nativeSessions) ?? null;
  test.skip(!host, "no online host with native sessions");
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null } });
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

for (const kind of ["native", "shell"] as const) {
  const open = async (page: Page): Promise<void> => {
    const target: Record<string, string> = kind === "shell" ? { kind } : { kind: "attach", backend: "native", session: workerSession() };
    await ready(page, `/terminal?${new URLSearchParams({ host: host!.id, ...target })}`);
    await expect(page.locator("[data-pdmux-surface] .xterm-rows")).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await shown(page)).trim(), { timeout: 15_000 }).not.toBe("");
  };

  test(`[TC-PDTERM-280] a click at columns 95, 96 and 223 reaches the program byte for byte (${kind})`, async ({ page, request }) => {
    test.setTimeout(120_000);
    if (kind === "native") await ensureWorkerSession(page, request, host!);
    const seen = await relay(page, true);
    await open(page);
    expect(seen.told).toEqual([true]);
    for (const column of [95, 96, 223]) {
      const name = `CLICK${column}`;
      const columns = await start(page, name, 12);
      expect(columns).toBeGreaterThan(223);
      await click(page, columns, column);
      await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(`${name}=${columns}=${report(column)}=`);
    }
  });

  test(`[TC-PDTERM-282] where the server does not say it takes them, the click is dropped and nothing else arrives (${kind})`, async ({ page, request }) => {
    test.setTimeout(120_000);
    if (kind === "native") await ensureWorkerSession(page, request, host!);
    const seen = await relay(page, false);
    await open(page);
    const columns = await start(page, "OLDER", 2);
    seen.sent.length = 0;
    await click(page, columns, 96);
    await click(page, columns, 223);
    await page.keyboard.type("ok");
    // The first two bytes the program reads are the keys typed after the clicks.
    await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(`OLDER=${columns}=6f6b=`);
    expect(seen.sent.map((frame) => [frame.type, frame.data])).toEqual([["input", "o"], ["input", "k"]]);
    expect(seen.told).toEqual([true]);
  });
}
