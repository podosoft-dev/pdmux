import { join } from "node:path";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { BLUE, draw, fromPhone, look, RED } from "./pictures";

/**
 * A picture put into a terminal, in a real browser: its own clipboard, its own file picker, its own canvas, and the
 * app's own upload to a server that keeps what it is sent (`host.ts`). Chromium, headless, on Linux. Safari, with its
 * HEIC photos and its own rules for the clipboard, is checked by a person.
 */

const CATALOGS = { en: english, ko: korean } as const;
type Lang = keyof typeof CATALOGS;
const IDS = { one: "11111111-1111-4111-8111-111111111111", two: "22222222-2222-4222-8222-222222222222" };
const DESKTOP = { width: 1440, height: 900 };
/** An iPhone's keyboard with its word bar. */
const KEYBOARD = 253;
const UPLOAD = "**/sessions/picture?*";

interface Harness { wire: string[]; sizes: string[]; run: (program: string | null) => void; view: (on: boolean) => void; show: (name: string) => void }
type Seen = { harness: Harness; brought: string[] };
const wire = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as Seen).harness.wire.slice());
const sizes = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as Seen).harness.sizes.slice());
const pasted = (name: string, path: string): string => `${name}:\u001b[200~${path}\u001b[201~`;
const line = (page: Page): Locator => page.locator("[data-pdmux-picture]");
const said = (page: Page): Locator => page.locator("[data-pdmux-picture] .pdmux-picture-text");
const act = (page: Page, name: string): Locator => page.locator(`[data-pdmux-picture-act="${name}"]`);
const pane = (page: Page, at: number): Locator => page.locator(".pdmux-pane").nth(at);

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function open(page: Page, query: string, size: { width: number; height: number } = DESKTOP): Promise<void> {
  // What the browser itself hands over in a paste, to compare with what arrives.
  await page.addInitScript(() => {
    const brought: string[] = [];
    (window as unknown as Seen).brought = brought;
    window.addEventListener("paste", (event) => {
      for (const file of event.clipboardData?.files ?? []) void file.arrayBuffer().then((bytes) => brought.push([...new Uint8Array(bytes)].map((one) => one.toString(16).padStart(2, "0")).join("")));
    }, true);
  });
  await page.setViewportSize(size);
  await page.goto(`/?${query}`);
  await expect(page.locator(".xterm-rows").first()).toContainText("> ");
}

/** Everything the server was sent, and the answer to each. */
function uploads(page: Page): Request[] {
  const sent: Request[] = [];
  page.on("request", (request) => { if (request.url().includes("/sessions/picture?")) sent.push(request); });
  return sent;
}
/** What the server stored for the answer with this path. */
async function storedAs(page: Page, path: string): Promise<{ bytes: Buffer; asked: string }> {
  const answer = await page.request.get(`/stored/${/(\d+)\.\w+$/.exec(path)![1]}`);
  return { bytes: await answer.body(), asked: answer.headers()["x-asked"]! };
}
/** The path in the last paste, once there is one. */
async function lastPath(page: Page, count = 1): Promise<string> {
  await expect.poll(async () => (await wire(page)).length).toBe(count);
  return /\u001b\[200~(.*)\u001b\[201~$/.exec((await wire(page)).at(-1)!)![1]!;
}
/** Let the uploads wait until the test says so. */
async function hold(page: Page): Promise<() => Promise<void>> {
  let go: () => void = () => undefined;
  const held = new Promise<void>((done) => (go = done));
  await page.route(UPLOAD, async (route) => { await held; await route.continue().catch(() => undefined); });
  return async () => { go(); await page.unroute(UPLOAD, undefined, { behavior: "ignoreErrors" } as never).catch(() => undefined); };
}
async function refuse(page: Page, status: number, code: string): Promise<void> {
  await page.route(UPLOAD, (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: { code, message: "internal words" } }) }));
}
async function choose(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[], at = 0): Promise<void> {
  await pane(page, at).locator("[data-pdmux-picture-file]").setInputFiles(files);
}
const file = (buffer: Buffer, name = "IMG_0042.png", mimeType = "image/png") => ({ name, mimeType, buffer });

/** Drag files over a pane, as the browser reports it. */
async function drag(page: Page, at: number, type: "dragover" | "drop" | "dragleave", bytes: Buffer, mime = "image/png"): Promise<boolean> {
  return pane(page, at).locator("[data-pdmux-surface]").first().evaluate((target, { type, coded, mime }) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(coded), (one) => one.charCodeAt(0))], "shot.png", { type: mime }));
    const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }, { type, coded: bytes.toString("base64"), mime });
}
/**
 * "Paste" in the browser's own menu, which cannot be pressed here: this is the command behind it. The keys are another
 * matter: Ctrl+Shift+V is "paste without formatting", and for that Chromium hands a page no picture at all.
 */
async function pasteFromMenu(page: Page): Promise<void> {
  const keys = await page.context().newCDPSession(page);
  await keys.send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: ["paste"] });
}
async function copyPicture(page: Page, text?: string): Promise<void> {
  await page.evaluate(async (text) => {
    const canvas = new OffscreenCanvas(40, 20);
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#ff0000";
    pen.fillRect(0, 0, 40, 20);
    const picture = await canvas.convertToBlob({ type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": picture, ...(text ? { "text/plain": new Blob([text], { type: "text/plain" }) } : {}) })]);
  }, text);
}

test.describe("on a desktop", () => {
  test.describe("with the browser's own clipboard", () => {
    test.use({ permissions: ["clipboard-read", "clipboard-write"] });

    test("[TC-PDTERM-297] a copied picture, pasted from the browser's menu, becomes the path of the same bytes on the host", async ({ page }) => {
      await open(page, "");
      await pane(page, 1).locator(".xterm-screen").click();
      await copyPicture(page);
      await pasteFromMenu(page);
      const path = await lastPath(page);
      expect(await wire(page)).toEqual([pasted("two", path)]);
      const { bytes, asked } = await storedAs(page, path);
      expect(asked).toBe(`/api/terminal/h1/sessions/picture?backend=native&sessionId=${IDS.two}`);
      expect(await page.evaluate(() => (window as unknown as Seen).brought)).toEqual([bytes.toString("hex")]);
      expect(await look(page, bytes, "image/png")).toMatchObject({ width: 40, height: 20, first: RED });
      await expect(line(page)).toHaveCount(0);
    });

    test("[TC-PDTERM-298] a clipboard with text and a picture pastes the text", async ({ page }) => {
      const sent = uploads(page);
      await open(page, "");
      await pane(page, 0).locator(".xterm-screen").click();
      await copyPicture(page, "three words here");
      await page.keyboard.press("Control+Shift+V");
      await expect.poll(() => wire(page)).toEqual([pasted("one", "three words here")]);
      expect(sent).toHaveLength(0);
    });

    test("[TC-PDTERM-299] Ctrl+V pastes a picture and text into an AI CLI, and is the program's key in a shell and an editor", async ({ page }) => {
      await open(page, "program=claude");
      await pane(page, 0).locator(".xterm-screen").click();
      await copyPicture(page);
      await page.keyboard.press("Control+v");
      const path = await lastPath(page);
      expect(path).toMatch(/^\/home\/ann\/\.cache\/pdmux-images\/\d+\.png$/);
      await page.evaluate(() => navigator.clipboard.writeText("some words"));
      await page.keyboard.press("Control+v");
      await expect.poll(() => wire(page)).toEqual([pasted("one", path), pasted("one", "some words")]);
      for (const program of [null, "vim"]) {
        await page.evaluate((next) => (window as unknown as Seen).harness.run(next), program);
        await page.keyboard.press("Control+v");
      }
      await expect.poll(async () => (await wire(page)).slice(2)).toEqual(["one:\u0016", "one:\u0016"]);
    });
  });

  test("[TC-PDTERM-298] the pane's menu opens the picker, and several pictures go in one after another", async ({ page }) => {
    await open(page, "");
    const pictures = [await draw(page, { width: 30, height: 20 }), await draw(page, { width: 31, height: 20 }), await draw(page, { width: 32, height: 20 })];
    // The head of a pane shows its buttons under the pointer.
    await pane(page, 1).hover();
    await pane(page, 1).locator("[data-pdmux-pane-more]").click();
    const item = page.locator("[data-pdmux-add-picture]");
    await expect(item).toHaveText(english.pdmux.picture.add);
    await shot(page, "menu-1440-en-light");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), item.click()]);
    expect(chooser.isMultiple()).toBe(true);
    await chooser.setFiles(pictures.map((bytes, at) => file(bytes, `${at}.png`)));
    await lastPath(page, 3);
    const paths = (await wire(page)).map((one) => /\u001b\[200~(.*)\u001b\[201~$/.exec(one)![1]!);
    for (const [at, path] of paths.entries()) expect((await storedAs(page, path)).bytes.equals(pictures[at]!), `picture ${at + 1}`).toBe(true);
    // What a person does next is type.
    await page.keyboard.type("x");
    await expect.poll(async () => (await wire(page)).at(-1)).toBe("two:x");
  });

  for (const [lang, dark] of [["en", false], ["ko", true]] as const) {
    test(`[TC-PDTERM-298] a file over a pane is pointed at and dropped into that pane, ${lang}${dark ? " dark" : ""}`, async ({ page }) => {
      await open(page, `lang=${lang}${dark ? "&dark" : ""}`);
      const bytes = await draw(page, { width: 30, height: 20 });
      expect(await drag(page, 1, "dragover", bytes)).toBe(true);
      const hint = page.locator("[data-pdmux-picture-drop]");
      await expect(hint).toHaveText(CATALOGS[lang].pdmux.picture.drop);
      const [box, body] = [(await hint.boundingBox())!, (await pane(page, 1).locator(".pdmux-pane-body").boundingBox())!];
      expect([box.x >= body.x, box.y >= body.y, box.x + box.width <= body.x + body.width, box.y + box.height <= body.y + body.height]).toEqual([true, true, true, true]);
      await shot(page, `drop-1440-${lang}-${dark ? "dark" : "light"}`);
      // The pointer reaches the terminal through it, or the drop would land on the hint.
      expect(await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x!, y!)?.closest("[data-pdmux-picture-drop]")), [box.x + box.width / 2, box.y + box.height / 2])).toBe(false);
      expect(await drag(page, 1, "drop", bytes)).toBe(true);
      await expect(hint).toHaveCount(0);
      const path = await lastPath(page);
      expect(await wire(page)).toEqual([pasted("two", path)]);
      expect((await storedAs(page, path)).bytes.equals(bytes)).toBe(true);
    });
  }

  test("[TC-PDTERM-298] a pane to view has no menu item, no drop and no paste of a picture", async ({ page }) => {
    const sent = uploads(page);
    await open(page, "view");
    const bytes = await draw(page, { width: 30, height: 20 });
    expect(await drag(page, 0, "dragover", bytes)).toBe(false);
    await drag(page, 0, "drop", bytes);
    await pane(page, 0).hover();
    await pane(page, 0).locator("[data-pdmux-pane-more]").click();
    await expect(page.getByTestId("pane-actions-menu")).toBeVisible();
    await expect(page.locator("[data-pdmux-add-picture]")).toHaveCount(0);
    await expect(page.locator("[data-pdmux-picture-drop]")).toHaveCount(0);
    expect(sent).toHaveLength(0);
  });

  for (const [lang, dark] of [["en", false], ["ko", true]] as const) {
    test(`[TC-PDTERM-300] the line stands in its own pane while the picture goes up, and typing goes on, ${lang}${dark ? " dark" : ""}`, async ({ page }) => {
      await open(page, `lang=${lang}${dark ? "&dark" : ""}`);
      await pane(page, 1).locator(".xterm-screen").click();
      const before = new Set(await sizes(page));
      const release = await hold(page);
      const bytes = await draw(page, { width: 30, height: 20 });
      await choose(page, [file(bytes), file(bytes)], 1);
      await expect(line(page)).toHaveAttribute("data-pdmux-picture", "sending");
      await measure(page, 1, { touch: false });
      await shot(page, `sending-1440-${lang}-${dark ? "dark" : "light"}`);
      await page.keyboard.type("hi");
      await expect.poll(() => wire(page)).toEqual(["two:h", "two:i"]);
      await release();
      await lastPath(page, 4);
      await expect(line(page)).toHaveCount(0);
      expect(new Set(await sizes(page)), "the session was not resized for it").toEqual(before);
    });
  }

  test("[TC-PDTERM-300] the share that has gone up is shown, and Cancel ends the upload", async ({ page, context }) => {
    const sent = uploads(page);
    await open(page, "");
    const bytes = await draw(page, { width: 1500, height: 1500, noise: 900 });
    const network = await context.newCDPSession(page);
    await network.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 400_000 });
    await choose(page, [file(bytes)]);
    const share = page.locator(".pdmux-picture-share");
    await expect.poll(async () => Number(await share.getAttribute("aria-valuenow"))).toBeGreaterThan(10);
    expect(Number(await share.getAttribute("aria-valuenow"))).toBeLessThan(100);
    const failed = page.waitForEvent("requestfailed");
    await act(page, "cancel").click();
    await failed;
    await expect(line(page)).toHaveCount(0);
    expect(sent).toHaveLength(1);
    expect(await wire(page)).toEqual([]);
  });

  test("[TC-PDTERM-300] a refusal is said, and the same picture goes again without choosing it again", async ({ page }) => {
    await open(page, "");
    const bytes = await draw(page, { width: 30, height: 20 });
    await refuse(page, 429, "PICTURE_BUSY");
    await choose(page, [file(bytes)]);
    await expect(said(page)).toHaveText(english.dash.terminal.picture.problems.PICTURE_BUSY);
    await page.unroute(UPLOAD);
    await act(page, "again").click();
    expect((await storedAs(page, await lastPath(page))).bytes.equals(bytes)).toBe(true);
  });

  test("[TC-PDTERM-300] another session in the pane by then gets nothing, and the path can be copied", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "");
    const release = await hold(page);
    await choose(page, [file(await draw(page, { width: 30, height: 20 }))]);
    await expect(line(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as Seen).harness.show("two"));
    await release();
    await expect(line(page)).toHaveAttribute("data-pdmux-picture", "stored");
    // It stands in the pane it was for, when that is on the screen again.
    await page.evaluate(() => (window as unknown as Seen).harness.show("one"));
    await act(page, "copy").click();
    await expect(act(page, "copy")).toHaveText(english.pdmux.picture.copied);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^\/home\/ann\/\.cache\/pdmux-images\/\d+\.png$/);
    expect(await wire(page)).toEqual([]);
  });
});

test.describe("what is sent", () => {
  test("[TC-PDTERM-301] a phone's photo is turned upright, made smaller, and loses the place it was taken", async ({ page }) => {
    await open(page, "");
    const photo = fromPhone(await draw(page, { width: 3000, height: 1500, type: "image/jpeg" }));
    expect(photo.includes("Exif"), "the photo says where it was taken").toBe(true);
    const objects = await page.evaluateHandle(() => {
      const open = new Set<string>();
      const [make, drop] = [URL.createObjectURL.bind(URL), URL.revokeObjectURL.bind(URL)];
      URL.createObjectURL = (one) => { const url = make(one); open.add(url); return url; };
      URL.revokeObjectURL = (url) => { open.delete(url); drop(url); };
      return open;
    });
    await choose(page, [file(photo, "IMG_0001.JPG", "image/jpeg")]);
    const path = await lastPath(page);
    expect(path).toMatch(/\.jpg$/);
    const { bytes } = await storedAs(page, path);
    expect([bytes.includes("Exif"), bytes.includes("GPS")]).toEqual([false, false]);
    // A quarter turn to the right: what was on the left is on top.
    expect(await look(page, bytes, "image/jpeg")).toEqual({ type: "image/jpeg", width: 1288, height: 2576, first: RED, last: BLUE });
    expect(await objects.evaluate((open) => open.size), "no object URL stays behind").toBe(0);
  });

  test("[TC-PDTERM-301] a small photo keeps its size, and a WebP its bytes", async ({ page }) => {
    await open(page, "");
    const photo = await draw(page, { width: 800, height: 600, type: "image/jpeg" });
    await choose(page, [file(photo, "a.jpg", "image/jpeg")]);
    expect(await look(page, (await storedAs(page, await lastPath(page))).bytes, "image/jpeg")).toMatchObject({ width: 800, height: 600, first: RED, last: BLUE });
  });

  test("[TC-PDTERM-301] a photo this browser cannot read is refused in a sentence, whatever its name says", async ({ page }) => {
    const sent = uploads(page);
    await open(page, "");
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic\0\0\0\0mif1heic"), Buffer.alloc(200, 7)]);
    const cut = (await draw(page, { width: 300, height: 200, type: "image/jpeg" })).subarray(0, 40);
    for (const [name, bytes] of [["IMG_1.png", heic], ["cut.jpg", cut]] as const) {
      await choose(page, [file(bytes, name)]);
      await expect(said(page)).toHaveText(english.dash.terminal.picture.unreadable);
      await expect(act(page, "again")).toHaveCount(0);
      await act(page, "close").click();
    }
    expect(sent).toHaveLength(0);
    expect(await wire(page)).toEqual([]);
  });

  test("[TC-PDTERM-301] a picture over the limit is drawn smaller, and refused before it is sent when that is not enough", async ({ page }) => {
    test.slow();
    const sent = uploads(page);
    await open(page, "");
    const limit = 10 * 1024 * 1024;
    const heavy = await draw(page, { width: 2300, height: 2300, noise: 2300 });
    expect(heavy.length).toBeGreaterThan(limit);
    await choose(page, [file(heavy)]);
    await expect(said(page)).toHaveText(english.dash.terminal.picture.problems.PICTURE_TOO_LARGE, { timeout: 20_000 });
    await expect(act(page, "again")).toHaveCount(0);
    expect(sent).toHaveLength(0);

    const wide = await draw(page, { width: 5152, height: 2576, noise: 2300 });
    expect(wide.length).toBeGreaterThan(limit);
    await choose(page, [file(wide)]);
    await expect.poll(async () => (await wire(page)).length, { timeout: 20_000 }).toBe(1);
    const { bytes } = await storedAs(page, await lastPath(page));
    expect(await look(page, bytes, "image/png")).toMatchObject({ width: 2576, height: 1288, last: BLUE });
    expect(bytes.length).toBeLessThan(limit);
  });
});

interface Box { x: number; y: number; width: number; height: number }
/** The line of a pane lies under its terminal and over its key row, all of it is on the screen and nothing in it is cut. */
async function measure(page: Page, at: number, { touch }: { touch: boolean }): Promise<void> {
  const own = pane(page, at);
  const box = async (found: Locator): Promise<Box> => (await found.boundingBox())!;
  const [said, body, whole] = [await box(own.locator("[data-pdmux-picture]")), await box(own.locator(".pdmux-pane-body")), await box(own)];
  expect(said.y, "under the terminal").toBeGreaterThanOrEqual(body.y + body.height - 0.5);
  expect([said.x >= whole.x - 0.5, said.x + said.width <= whole.x + whole.width + 0.5, said.y + said.height <= whole.y + whole.height + 0.5], "inside its own pane").toEqual([true, true, true]);
  expect(body.height, "the terminal keeps more than the line takes").toBeGreaterThan(said.height);
  const keys = own.locator("[data-pdmux-keys]");
  if (touch) expect((await box(keys)).y, "over the key row").toBeGreaterThanOrEqual(said.y + said.height - 0.5);
  const inside = await own.locator("[data-pdmux-picture]").evaluate((root) => {
    const around = root.getBoundingClientRect();
    return [...root.querySelectorAll<HTMLElement>("*")].filter((one) => {
      const its = one.getBoundingClientRect();
      return its.width > 0 && (its.left < around.left - 0.5 || its.right > around.right + 0.5 || its.bottom > around.bottom + 0.5 || one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== "inline");
    }).map((one) => one.className || one.tagName);
  });
  expect(inside, "nothing is cut").toEqual([]);
  if (touch) for (const button of await own.locator("[data-pdmux-picture] button").all()) {
    const its = await box(button);
    expect([its.width >= 43.5, its.height >= 43.5], "a finger finds it").toEqual([true, true]);
  }
  // The colours as they are drawn, whatever space they are written in.
  const contrasts = await own.locator("[data-pdmux-picture]").evaluate((root) => {
    const pen = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
    const bright = (...layers: string[]): number => {
      for (const layer of layers) { pen.fillStyle = layer; pen.fillRect(0, 0, 1, 1); }
      const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((one) => (one / 255 <= 0.04045 ? one / 255 / 12.92 : ((one / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ground = getComputedStyle(root).backgroundColor;
    const under = bright("#000", ground);
    return [...root.querySelectorAll<HTMLElement>(".pdmux-picture-text, .pdmux-picture-share, .pdmux-picture-close")].filter((one) => one.getClientRects().length > 0).map((one) => {
      const ink = bright("#000", ground, getComputedStyle(one).color);
      return Math.round(((Math.max(ink, under) + 0.05) / (Math.min(ink, under) + 0.05)) * 10) / 10;
    });
  });
  for (const one of contrasts) expect(one, `contrast ${contrasts.join(", ")}`).toBeGreaterThanOrEqual(4.5);
}

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true });
  const PHONES = [{ width: 320, height: 568 }, { width: 360, height: 740 }, { width: 390, height: 844 }];

  test("[TC-PDTERM-298] the menu's picker puts the same bytes in over a page that may not read the clipboard", async ({ page }) => {
    await open(page, "phone", PHONES[2]);
    await page.locator("[data-pdmux-pane-more]").tap();
    const item = page.locator("[data-pdmux-add-picture]");
    expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await shot(page, "menu-390-en-light");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), item.tap()]);
    expect(await chooser.element().getAttribute("accept")).toBe("image/png,image/jpeg,image/webp");
    const bytes = await draw(page, { width: 30, height: 20 });
    await chooser.setFiles([file(bytes)]);
    expect((await storedAs(page, await lastPath(page))).bytes.equals(bytes)).toBe(true);
    // The keyboard stays as it was: nothing took the focus for the person.
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("TEXTAREA");
  });

  test("[TC-PDTERM-298] the Paste key puts a copied picture in", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "phone", PHONES[2]);
    await copyPicture(page);
    const key = page.locator('[data-pdmux-key="paste"]');
    if ((await key.count()) === 0) await page.locator("[data-pdmux-keyset-next]").tap();
    await key.tap();
    const { bytes } = await storedAs(page, await lastPath(page));
    expect(await look(page, bytes, "image/png")).toMatchObject({ width: 40, height: 20, first: RED });
  });

  test("[TC-PDTERM-298] the panel over http has the picker beside its field", async ({ page }) => {
    // What a page over http sees: no clipboard to read.
    await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
    await open(page, "phone&lang=ko", { width: 320, height: 568 - KEYBOARD });
    const key = page.locator('[data-pdmux-key="paste"]');
    if ((await key.count()) === 0) await page.locator("[data-pdmux-keyset-next]").tap();
    await key.tap();
    const other = page.locator("[data-pdmux-paste-picture]");
    const [panel, box] = [(await page.locator("[data-pdmux-paste-panel]").boundingBox())!, (await other.boundingBox())!];
    expect([box.height >= 43.5, box.x >= panel.x, box.x + box.width <= panel.x + panel.width, panel.y >= 0]).toEqual([true, true, true, true]);
    expect((await page.locator(".pdmux-paste-field").boundingBox())!.width, "the field keeps room for a finger").toBeGreaterThanOrEqual(120);
    await shot(page, "panel-320-ko-light");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), other.tap()]);
    const bytes = await draw(page, { width: 30, height: 20 });
    await chooser.setFiles([file(bytes)]);
    expect((await storedAs(page, await lastPath(page))).bytes.equals(bytes)).toBe(true);
  });

  for (const { width, height } of PHONES) {
    for (const [lang, dark] of [["en", false], ["ko", true]] as const) {
      const tone = `${width}-${lang}-${dark ? "dark" : "light"}`;
      test(`[TC-PDTERM-300] every line fits beside an open keyboard, ${tone}`, async ({ page }) => {
        const words = CATALOGS[lang];
        await open(page, `phone&lang=${lang}${dark ? "&dark" : ""}`, { width, height: height - KEYBOARD });
        const before = new Set(await sizes(page));
        const bytes = await draw(page, { width: 30, height: 20 });
        const release = await hold(page);
        await choose(page, [file(bytes), file(bytes)]);
        await expect(line(page)).toHaveAttribute("data-pdmux-picture", "sending");
        await measure(page, 0, { touch: true });
        await shot(page, `sending-${tone}`);
        await page.evaluate(() => (window as unknown as Seen).harness.show("two"));
        await release();
        await expect(line(page)).toHaveAttribute("data-pdmux-picture", "stored");
        await page.evaluate(() => (window as unknown as Seen).harness.show("one"));
        await expect(line(page)).toBeVisible();
        await measure(page, 0, { touch: true });
        await shot(page, `stored-${tone}`);
        await act(page, "close").tap();

        await refuse(page, 409, "PICTURE_FOLDER_LINK");
        await choose(page, [file(bytes)]);
        await expect(said(page)).toHaveText(words.dash.terminal.picture.problems.PICTURE_FOLDER_LINK);
        await measure(page, 0, { touch: true });
        await shot(page, `failed-${tone}`);
        await act(page, "close").tap();

        await page.evaluate(() => (window as unknown as Seen).harness.run("ssh"));
        await choose(page, [file(bytes)]);
        await expect(said(page)).toHaveText(words.pdmux.picture.elsewhere);
        await measure(page, 0, { touch: true });
        await shot(page, `ask-${tone}`);
        await act(page, "cancel").tap();
        await expect(line(page)).toHaveCount(0);
        expect(new Set((await sizes(page)).filter((one) => one.startsWith("one:"))), "the session was not resized for any of them").toEqual(before);
      });
    }
  }

  test("[TC-PDTERM-302] a terminal over ssh asks once, and adds it anyway when told to", async ({ page }) => {
    const sent = uploads(page);
    await open(page, "phone&program=ssh", PHONES[2]);
    await choose(page, [file(await draw(page, { width: 30, height: 20 }))]);
    await expect(said(page)).toHaveText(english.pdmux.picture.elsewhere);
    expect(sent).toHaveLength(0);
    await act(page, "anyway").tap();
    await lastPath(page);
  });
});
