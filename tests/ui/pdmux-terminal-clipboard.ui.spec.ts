import { devices, type Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { typeLine } from "../helpers/terminal-typing";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";

/**
 * Text a program copies with OSC 52, from a shell on a real host to this browser's clipboard: the
 * agent takes it out of the output and sends it to the one screen a person is using.
 *
 * ⚠ ANOTHER SCREEN IS JUDGED BY WHAT IT DID, NOT BY THE CLIPBOARD. Two contexts of one browser may
 * share one clipboard, so each page records its own writes and the `clipboard` frames it was sent.
 */
interface HostRow { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }
interface Watched { __writes: string[]; __refuse: boolean; __pressed: boolean }

const SLOT = "program-copy";
const SENTINEL = "copied-before";
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;

/** Records every clipboard write of the page. While `__refuse` is on it takes one only inside a click, as Safari does. */
async function watch(page: Page): Promise<{ frames: string[] }> {
  const frames: string[] = [];
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as { type?: string; text?: string };
      if (frame.type === "clipboard") frames.push(frame.text ?? "");
      socket.send(message);
    });
  });
  await page.addInitScript(() => {
    const state = window as unknown as Watched;
    state.__writes = [];
    state.__refuse = false;
    state.__pressed = false;
    window.addEventListener("click", () => { state.__pressed = true; setTimeout(() => { state.__pressed = false; }, 0); }, { capture: true });
    const refused = (): boolean => state.__refuse && !state.__pressed;
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (text: string): Promise<void> => {
      if (refused()) return Promise.reject(new DOMException("refused", "NotAllowedError"));
      state.__writes.push(text);
      return write(text);
    };
    const command = document.execCommand.bind(document);
    document.execCommand = (name: string, ui?: boolean, value?: string): boolean => {
      if (name !== "copy") return command(name, ui, value);
      if (refused()) return false;
      state.__writes.push("execCommand");
      return command(name, ui, value);
    };
  });
  return { frames };
}

const writes = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as Watched).__writes);
const clipboard = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** Puts the sentinel on the clipboard and forgets the write, so only a program's copy counts after it. */
async function sentinel(page: Page): Promise<void> {
  await page.evaluate(async (text) => {
    await navigator.clipboard.writeText(text);
    (window as unknown as Watched).__writes.length = 0;
  }, SENTINEL);
  expect(await clipboard(page)).toBe(SENTINEL);
}

/** Types a line into the pane's shell. */
async function line(page: Page, text: string): Promise<void> {
  // A new attachment can paint empty rows before it will take input. Losing the first
  // few characters of a quoted command leaves the shared shell at a continuation prompt.
  const rows = page.locator("[data-pdmux-surface] .xterm-rows").first();
  await expect(rows).toHaveText(/\S/, { timeout: 20_000 });
  await rows.click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

const shown = (page: Page): Promise<string> => page.locator("[data-pdmux-surface]").first().innerText();

let saved: SavedLayout | null = null;
let host: HostRow | null = null;
test.beforeEach(async ({ request, context, baseURL }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  host = hosts.find((row) => row.online && row.enabled && row.terminal?.nativeSessions) ?? null;
  test.skip(!host, "no online host with native sessions: copies are the session engine's");
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL ?? "http://localhost:5001" });
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

test("[TC-PDWEB-488] a shell's OSC 52 reaches the clipboard of the screen that typed, and of no other", async ({ page, request, browser, e2eState }) => {
  test.setTimeout(120_000);
  const text = `osc52 ${Date.now()}\nsecond line \u{1F389}`;
  await ensureWorkerSession(page, request, host!);
  const desktop = await watch(page);
  await ready(page, "/terminals");
  const context = await browser.newContext({ ...iphone, storageState: e2eState, locale: "en-US" });
  try {
    const other = await context.newPage();
    const phone = await watch(other);
    await ready(other, "/terminals");
    await expect(other.locator("[data-pdmux-pane]:not([hidden]) [data-pdmux-surface] .xterm-rows")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("[data-pdmux-surface] .xterm-rows").first()).toBeVisible({ timeout: 20_000 });

    await sentinel(page);
    await line(page, `printf '\\033]52;c;%s\\a' '${base64(text)}'; printf '%24s%s\\n' '' co''pied`);
    await expect.poll(() => clipboard(page), { timeout: 15_000 }).toBe(text);
    expect(await writes(page)).toEqual([text]);

    // The other screen shows the same session, so it has had every frame there was for it. The marker
    // stands in column 24: a phone shows 46 columns of the wider terminal and may stay moved to the
    // right by any number of the rest, where the typing left it.
    await expect.poll(() => shown(other), { timeout: 15_000 }).toContain("copied");
    expect(desktop.frames).toEqual([text]);
    expect(phone.frames).toEqual([]);
    expect(await writes(other)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("[TC-PDWEB-488][TC-PDWEB-486] a plain drag in a program that handles the mouse copies what the program picked, in a window of its own", async ({ page, request }) => {
  test.setTimeout(120_000);
  const text = `dragged ${Date.now()}`;
  await ensureWorkerSession(page, request, host!);
  const { frames } = await watch(page);
  await ready(page, `/terminal?${new URLSearchParams({ host: host!.id, kind: "attach", backend: "native", session: workerSession() })}`);
  const surface = page.locator("[data-pdmux-surface]");
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
  // Fullscreen, mouse reports on; it copies when a button is released (the report ends in `m`) and leaves on `q`.
  const program = `stty raw -echo; printf "\\033[?1049h\\033[?1002h\\033[?1006hMOUSE""READY"; while IFS= read -rsn1 c; do case $c in m) printf "\\033]52;c;${base64(text)}\\a";; q) break;; esac; done; printf "\\033[?1006l\\033[?1002l\\033[?1049l"; stty sane`;
  let running = false;
  try {
    await line(page, `bash -c '${program}'`);
    await expect.poll(() => shown(page), { timeout: 15_000 }).toContain("MOUSEREADY");
    running = true;
    await sentinel(page);
    const box = (await surface.boundingBox())!;
    await page.mouse.move(box.x + 60, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + 90, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => clipboard(page), { timeout: 15_000 }).toBe(text);
    expect(frames).toEqual([text]);
    expect(await writes(page)).toEqual([text]);
  } finally {
    // Quit the raw program or cancel an incomplete command at the worker's shell.
    await page.keyboard.type("q");
    if (!running) await page.keyboard.press("Control+c");
  }
});

test("[TC-PDWEB-489] a plain shell's OSC 52 reaches the clipboard, and one nobody typed into changes nothing", async ({ page }) => {
  test.setTimeout(120_000);
  const text = `plain shell ${Date.now()}\nsecond line \u{1F389}`;
  const { frames } = await watch(page);
  // No `session`: a shell of its own, which the agent relays byte for byte instead of drawing it.
  await ready(page, `/terminal?${new URLSearchParams({ host: host!.id, kind: "shell" })}`);
  const surface = page.locator("[data-pdmux-surface]");
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await shown(page)).trim(), { timeout: 15_000 }).not.toBe("");
  await sentinel(page);
  await line(page, `printf '\\033]52;c;%s\\a' '${base64(text)}'; echo co""pied`);
  await expect.poll(() => clipboard(page), { timeout: 15_000 }).toBe(text);
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain("copied");
  expect(frames).toEqual([text]);
  expect(await writes(page)).toEqual([text]);

  // The same copy seven seconds after the last key: the agent's limit is five.
  await sentinel(page);
  await line(page, `sleep 7; printf '\\033]52;c;%s\\a' '${base64(text)}'; echo la""ter`);
  await expect.poll(() => shown(page), { timeout: 20_000 }).toContain("later");
  expect(frames).toEqual([text]);
  expect(await writes(page)).toEqual([]);
  expect(await clipboard(page)).toBe(SENTINEL);
});

test("[TC-PDWEB-486] a host cannot make an idle screen a used one by having its terminal answer", async ({ page, request }) => {
  test.setTimeout(120_000);
  await ensureWorkerSession(page, request, host!);
  // A host that does not keep the agent's rule: what it sends is put on the page's own socket, and once
  // it speaks the real session neither hears nor says anything.
  let speaking = false;
  let deliver = (_frame: object): void => {};
  let screen: Record<string, unknown> | null = null;
  const sent: string[] = [];
  await watch(page);
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message)) as { type?: string; data?: string };
      if (speaking && frame.type === "input") sent.push(frame.data ?? "");
      else server.send(message);
    });
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as Record<string, unknown>;
      if (speaking && frame.type === "screen") return;
      if (frame.type === "screen") screen = frame;
      socket.send(message);
    });
    deliver = (frame) => socket.send(JSON.stringify(frame));
  });
  await ready(page, `/terminal?${new URLSearchParams({ host: host!.id, kind: "attach", backend: "native", session: workerSession() })}`);
  const surface = page.locator("[data-pdmux-surface]");
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => screen !== null).toBe(true);
  await sentinel(page);
  const termId = screen!.termId as string;
  speaking = true;

  // Every query the terminal library answers, and reports of a pointer that only passes over.
  const queries = ["[c", "[>c", "[5n", "[6n", "[?6n", "[4$p", "[?2004$p", "[18t", "]10;?\u0007", "]11;?\u0007", "]4;1;?\u0007", "P$qm\u001b\\", "[?1004h", "[?1003h", "[?1006h"];
  deliver({ ...screen!, data: `${String(screen!.data)}${queries.map((query) => `\u001b${query}`).join("")}` });
  const box = (await surface.boundingBox())!;
  await expect.poll(() => sent.join("")).toContain("\u001b[?1;2c");
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.move(box.x + 200, box.y + 90, { steps: 6 });
  await expect.poll(() => sent.join("")).toContain("\u001b[<35;");
  expect(sent.length, "the terminal answered the queries").toBeGreaterThan(9);
  deliver({ type: "clipboard", termId, text: "from the host" });
  // The notice would have come as well: a frame after the first one shows that it was read.
  deliver({ ...screen!, data: `${String(screen!.data)}\u001b[1;1HAFTERCOPY` });
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain("AFTERCOPY");
  expect(await writes(page)).toEqual([]);
  expect(await clipboard(page)).toBe(SENTINEL);

  // The same frame after one key arrives, so it was the rule that held it.
  await surface.locator(".xterm-rows").click();
  await page.keyboard.press("Backspace");
  deliver({ type: "clipboard", termId, text: "from the host" });
  await expect.poll(() => writes(page)).toEqual(["from the host"]);
});

// A window of its own with a mouse, and the dashboard on a phone, where the notice lies over the key bar's place.
for (const [name, viewport, locale, words] of [["wide", { width: 1440, height: 900 }, "en", english], ["phone", { width: 390, height: 664 }, "ko", korean]] as const) {
  test(`[TC-PDWEB-487] a browser that refuses the write shows a button that copies (${name})`, async ({ browser, page, request, e2eState, baseURL }, info) => {
    test.setTimeout(120_000);
    const origin = baseURL ?? "http://localhost:5001";
    const phone = name === "phone";
    const text = `refused ${Date.now()}`;
    await ensureWorkerSession(page, request, host!);
    const context = await browser.newContext({ ...(phone ? iphone : {}), viewport, storageState: e2eState, locale });
    try {
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
      await context.addCookies([{ name: "locale", value: locale, url: origin }]);
      const own = await context.newPage();
      await watch(own);
      await ready(own, phone ? "/terminals" : `/terminal?${new URLSearchParams({ host: host!.id, kind: "attach", backend: "native", session: workerSession() })}`);
      const surface = own.locator("[data-pdmux-pane]:not([hidden]) [data-pdmux-surface]");
      await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
      if (phone) await expect(surface.locator(".xterm-rows")).toHaveText(/\S/, { timeout: 20_000 });
      await sentinel(own);
      await own.evaluate(() => { (window as unknown as Watched).__refuse = true; });
      const command = `printf '\\033]52;c;%s\\a' '${base64(text)}'`;
      await (phone ? typeLine(own, surface, command) : line(own, command));

      const toast = own.locator("[data-sonner-toast][data-visible='true']");
      await expect(toast).toContainText(words.pdmux.pane.programCopyRefused, { timeout: 15_000 });
      await expect(toast).not.toContainText(text);
      expect(await clipboard(own), "the refused write changed nothing").toBe(SENTINEL);
      const button = toast.getByRole("button", { name: words.pdmux.pane.programCopy, exact: true });
      await own.waitForTimeout(500); // the notice slides in
      await own.screenshot({ path: info.outputPath(`refused-${name}.png`) });
      const [box, outer] = [(await button.boundingBox())!, (await toast.boundingBox())!];
      expect(box.height, "the button's height").toBeGreaterThanOrEqual(phone ? 44 : 32);
      expect(outer.x, "the notice starts on the screen").toBeGreaterThanOrEqual(0);
      expect(outer.x + outer.width, "the notice ends on the screen").toBeLessThanOrEqual(viewport.width);
      expect(box.x + box.width, "the button is inside the notice").toBeLessThanOrEqual(outer.x + outer.width);

      await button.click();
      await expect.poll(() => clipboard(own)).toBe(text);
      await expect(toast).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}
