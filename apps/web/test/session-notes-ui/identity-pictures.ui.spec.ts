import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { contrast } from "../contrast";
import type { HostState } from "./shell.svelte";

const HOST = "11111111-1111-4111-8111-111111111111";
const report = (page: Page, detail: HostState) => page.evaluate((data) => {
  window.dispatchEvent(new CustomEvent("host-state", { detail: data }));
}, detail);

/** A made-up one-colour square, as an upload would be. */
function square(red: number, green: number, blue: number): Buffer {
  const chunk = (type: string, bytes: Buffer): Buffer => {
    const block = Buffer.alloc(bytes.length + 12);
    block.writeUInt32BE(bytes.length);
    block.write(type, 4);
    bytes.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([0, red, green, blue, 255]))), chunk("IEND", Buffer.alloc(0))]);
}

async function open(page: Page, { dark = false, pictures = [] as object[], lang = "en" } = {}): Promise<{ host: Locator; session: Locator }> {
  await page.route("**/api/identity-icons/**", (route) => route.request().url().includes("broken")
    ? route.fulfill({ status: 404, body: "" })
    : route.fulfill({ contentType: "image/png", body: route.request().url().includes("/dark/") ? square(240, 180, 40) : square(40, 120, 220) }));
  await page.route(`**/api/hosts/${HOST}/icon/*`, (route) => route.fulfill({ contentType: "image/png", body: square(180, 40, 90) }));
  await page.setViewportSize({ width: 390, height: 680 });
  await page.goto(`/?part=list&lang=${lang}${dark ? "&dark" : ""}&pictures=${encodeURIComponent(JSON.stringify(pictures))}`);
  return { host: page.locator("[data-pdmux-item=host] [data-identity]"), session: page.locator('[data-pdmux-session="checkout-api"] [data-identity]') };
}

/** The picture a person sees: a theme's twin is in the page and not drawn. */
const shown = (icon: Locator): Locator => icon.locator("img:visible");
const loaded = async (icon: Locator, src: string | RegExp): Promise<void> => {
  await expect(shown(icon)).toHaveCount(1);
  await expect(shown(icon)).toHaveAttribute("src", src);
  await expect.poll(() => shown(icon).evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
};
const BARE = "rgba(0, 0, 0, 0)";
const ground = (image: Locator): Promise<string> => image.evaluate((node) => getComputedStyle(node).backgroundColor);
const linux = (distributionId: string, more: HostState = {}): HostState => ({ os: "linux", distributionId, ...more });

test("[TC-PDHOST-138] the systems whose owners allow it show their own picture", async ({ page }) => {
  const { host } = await open(page);
  for (const [id, file] of [["rocky", "rocky.svg"], ["linuxmint", "linuxmint.ico"], ["debian", "debian.svg"], ["gentoo", "linux.png"]] as const) {
    await report(page, linux(id));
    await loaded(host, `/identity/${file}`);
  }
});

test("[TC-PDHOST-139] programs show their own picture, the one made for the screen", async ({ page }) => {
  for (const dark of [false, true]) {
    const { session } = await open(page, { dark });
    await report(page, linux("debian", { session: { shell: "bash", foregroundProgram: "tmux" } }));
    await loaded(session, "/identity/tmux.png");
    await report(page, linux("debian", { session: { shell: "bash", activity: { state: "busy", profile: "opencode", source: "process" } } }));
    await loaded(session, dark ? "/identity/opencode-dark.svg" : "/identity/opencode.svg");
  }
});

test("[TC-PDHOST-140] letter marks have colour and readable letters, and no picture stands on a white box", async ({ page }) => {
  for (const dark of [false, true]) {
    const { host } = await open(page, { dark });
    for (const id of ["ubuntu", "rhel", "fedora", "arch"]) {
      await report(page, linux(id));
      const mark = host.locator("[data-mark]");
      await expect(mark).toBeVisible();
      const colour = await mark.evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(colour, id).not.toBe("rgba(0, 0, 0, 0)");
      // Not a grey: its three parts differ.
      expect(new Set(colour.match(/\d+/g)?.slice(0, 3)).size, `${id} ${colour}`).toBeGreaterThan(1);
      expect(await contrast(mark), `${id} ${dark ? "dark" : "light"}`).toBeGreaterThanOrEqual(4.5);
    }
    await report(page, linux("rocky"));
    await loaded(host, "/identity/rocky.svg");
    expect(await ground(shown(host))).toBe(BARE);
    // Debian's red does not read on a dark screen: a light patch there, none on a light one.
    await report(page, linux("debian"));
    await loaded(host, "/identity/debian.svg");
    expect(await ground(shown(host))).toBe(dark ? "rgb(244, 244, 245)" : BARE);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/debian-list-${dark ? "dark" : "light"}-390.png` });
  }
});

test("[TC-PDHOST-140] an uploaded picture never gets the patch", async ({ page }) => {
  const { host } = await open(page, { dark: true, pictures: [{ key: "debian", theme: "light", imageId: "d1" }] });
  await report(page, linux("debian"));
  await loaded(host, "/api/identity-icons/debian/light/d1");
  expect(await ground(shown(host))).toBe(BARE);
  await report(page, linux("debian", { iconMode: "upload", iconImageId: "22222222-2222-4222-8222-222222222222" }));
  await loaded(host, /icon\/22222222/);
  expect(await ground(shown(host))).toBe(BARE);
});

test("[TC-PDHOST-140] the patch is behind exactly the shipped pictures that do not read on dark surfaces", async ({ page }) => {
  await open(page, { dark: true });
  const assets = new URL("../../static/identity/", import.meta.url);
  // The pictures with one file for both screens; OpenCode has its owner's dark file.
  const files = ["bash.png", "debian.svg", "git.svg", "go.png", "linux.png", "linuxmint.ico", "nu.png", "nvim.svg", "python.png", "rocky.svg", "tmux.png", "vim.svg", "zsh.svg"];
  const unread: string[] = [];
  for (const file of files) {
    const type = file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".ico") ? "image/x-icon" : "image/png";
    const share = await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const light = (pixel: ArrayLike<number>): number => [pixel[0]!, pixel[1]!, pixel[2]!].map((v) => v / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
      // The page, the terminal, a pane head and the focused pane head of the dark terminal theme.
      const grounds = ["oklch(0.145 0 0)", "#2b2b2b", "color-mix(in oklab, #d2d2d2 14%, #2b2b2b)", "color-mix(in oklab, #d2d2d2 25%, #2b2b2b)"].map((color) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return light(context.getImageData(0, 0, 1, 1).data);
      });
      context.clearRect(0, 0, 64, 64);
      const scale = Math.min(64 / image.naturalWidth, 64 / image.naturalHeight);
      context.drawImage(image, 0, 0, image.naturalWidth * scale, image.naturalHeight * scale);
      const data = context.getImageData(0, 0, 64, 64).data;
      const pixels: number[] = [];
      for (let at = 0; at < data.length; at += 4) if (data[at + 3]! > 200) pixels.push(light(data.slice(at, at + 3)));
      return Math.min(...grounds.map((ground) => pixels.filter((one) => (Math.max(one, ground) + 0.05) / (Math.min(one, ground) + 0.05) >= 3).length / pixels.length));
    }, `data:${type};base64,${readFileSync(new URL(file, assets)).toString("base64")}`);
    if (share < 1 / 3) unread.push(file.split(".")[0]!);
  }
  // Each of those, and no other, stands on the patch.
  const { host, session } = await open(page, { dark: true });
  const patched: string[] = [];
  for (const [id, file] of [["debian", "debian.svg"], ["gentoo", "linux.png"], ["linuxmint", "linuxmint.ico"], ["rocky", "rocky.svg"]] as const) {
    await report(page, linux(id));
    await loaded(host, `/identity/${file}`);
    if (await ground(shown(host)) !== BARE) patched.push(file.split(".")[0]!);
  }
  for (const id of ["bash", "git", "go", "nu", "nvim", "python", "tmux", "vim", "zsh"]) {
    await report(page, linux("debian", { session: { shell: "bash", foregroundProgram: id } }));
    await loaded(session, new RegExp(`/identity/${id}\\.`));
    if (await ground(shown(session)) !== BARE) patched.push(id);
  }
  expect(patched.sort()).toEqual(unread.sort());
});

const PICTURES = [
  { key: "ubuntu", theme: "light", imageId: "u1" },
  { key: "claude", theme: "light", imageId: "c1" },
  { key: "claude", theme: "dark", imageId: "c2" },
];

test("[TC-PDHOST-147] an administrator's picture is shown for the screen it was made for, after a host's own upload", async ({ page }) => {
  for (const dark of [false, true]) {
    const { host, session } = await open(page, { dark, pictures: PICTURES });
    await report(page, linux("ubuntu", { session: { shell: "bash", activity: { state: "waiting", profile: "claude", source: "process" } } }));
    // One picture serves both screens when there is no dark one.
    await loaded(host, "/api/identity-icons/ubuntu/light/u1");
    await loaded(session, dark ? "/api/identity-icons/claude/dark/c2" : "/api/identity-icons/claude/light/c1");
    await loaded(page.getByTestId("session-list-attention").locator('[data-identity="claude"]'), dark ? /claude\/dark\/c2/ : /claude\/light\/c1/);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/list-en-${dark ? "dark" : "light"}-390.png` });
    await report(page, linux("ubuntu", { iconMode: "upload", iconImageId: "22222222-2222-4222-8222-222222222222" }));
    await loaded(host, `/api/hosts/${HOST}/icon/22222222-2222-4222-8222-222222222222`);
  }
});

test("[TC-PDHOST-148] a picture that does not open falls back to the shipped icon, then to the mark", async ({ page }) => {
  const broken = [{ key: "debian", theme: "light", imageId: "broken" }, { key: "ubuntu", theme: "light", imageId: "broken" }];
  const { host, session } = await open(page, { pictures: broken });
  await report(page, linux("debian", { session: { shell: "bash" } }));
  await loaded(host, "/identity/debian.svg");
  await report(page, linux("ubuntu", { session: { shell: "bash" } }));
  await expect(host.locator("[data-mark]")).toBeVisible();
  await expect(host.locator("img")).toHaveCount(0);
  await loaded(session, "/identity/bash.png");
});
