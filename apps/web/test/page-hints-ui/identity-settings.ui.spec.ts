import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

/** The settings page's icon list, answered from a list the PUT and DELETE routes change as the server does. */
async function setup(page: Page, { fail = false } = {}): Promise<{ sent: string[] }> {
  await serve(page);
  const sent: string[] = [];
  const list: { key: string; theme: string; imageId: string }[] = [];
  let made = 0;
  let picture = Buffer.alloc(0);
  await page.route("**/api/identity-icons**", async (route) => {
    const request = route.request();
    const [, , , key, theme] = new URL(request.url()).pathname.split("/");
    const method = request.method();
    if (method === "GET" && !key) {
      return fail ? route.fulfill({ status: 503, json: { success: false, error: { code: "UNAVAILABLE", message: "", statusCode: 503 } } }) : route.fulfill({ json: { icons: list } });
    }
    if (method === "GET") return route.fulfill({ contentType: "image/png", body: picture });
    sent.push(`${method} ${key} ${theme}`);
    const at = list.findIndex((ref) => ref.key === key && ref.theme === theme);
    if (at >= 0) list.splice(at, 1);
    if (method === "PUT") {
      picture = Buffer.from((request.postDataJSON() as { image: string }).image.split(",")[1]!, "base64");
      list.push({ key: key!, theme: theme!, imageId: `id${++made}` });
    }
    return route.fulfill({ json: method === "PUT" ? { key, theme, imageId: `id${made}` } : { removed: true } });
  });
  return { sent };
}

/** A made-up coloured square, drawn in the page. */
async function square(page: Page, colour: string): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  const url = await page.evaluate((fill) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d")!;
    context.fillStyle = fill;
    context.fillRect(0, 0, 64, 64);
    return canvas.toDataURL("image/png");
  }, colour);
  return { name: "square.png", mimeType: "image/png", buffer: Buffer.from(url.split(",")[1]!, "base64") };
}

async function upload(page: Page, key: string, button: string, colour: string): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId(`identity-icon-${key}`).getByTestId(button).click();
  await (await chooser).setFiles(await square(page, colour));
}

test("[TC-PDHOST-149] each icon is uploaded, given a dark picture and reset, and shows without a reload", async ({ page }) => {
  const { sent } = await setup(page);
  await page.goto("/?part=icons");
  const row = page.getByTestId("identity-icon-ubuntu");
  const preview = row.getByTestId("identity-icon-preview");
  await expect(preview.locator("[data-mark]")).toBeVisible();
  await expect(row.getByTestId("identity-icon-reset")).toHaveCount(0);
  // The device kinds are not offered.
  await expect(page.getByTestId("identity-icon-server")).toHaveCount(0);

  await upload(page, "ubuntu", "identity-icon-upload", "#2d6cdf");
  await expect(preview.locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/light/id1");
  await upload(page, "ubuntu", "identity-icon-upload-dark", "#e0a030");
  await expect(row.getByTestId("identity-icon-dark-preview").locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/dark/id2");
  await row.getByTestId("identity-icon-reset").click();
  await expect(preview.locator("[data-mark]")).toBeVisible();
  await expect(row.getByTestId("identity-icon-dark-preview")).toHaveCount(0);
  expect(sent).toEqual(["PUT ubuntu light", "PUT ubuntu dark", "DELETE ubuntu dark", "DELETE ubuntu light"]);
});

test("[TC-PDHOST-149] a file that is not a picture is explained and nothing is sent", async ({ page }) => {
  const { sent } = await setup(page);
  await page.goto("/?part=icons&lang=ko");
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("identity-icon-bash").getByTestId("identity-icon-upload").click();
  await (await chooser).setFiles({ name: "icon.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
  await expect(page.getByTestId("identity-icon-bash").getByRole("alert")).toContainText("PNG");
  expect(sent).toEqual([]);
});

test("[TC-PDHOST-148] a list that cannot be read is said, and no icon is called built-in", async ({ page }) => {
  await setup(page, { fail: true });
  await page.goto("/?part=icons");
  await expect(page.getByTestId("identity-icon-settings").getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("identity-icon-ubuntu")).toHaveCount(0);
});

test("[TC-PDHOST-149] on a dark screen the light picture can still be checked beside the dark one", async ({ page }) => {
  await setup(page);
  await page.goto("/?part=icons&dark");
  const row = page.getByTestId("identity-icon-ubuntu");
  const preview = row.getByTestId("identity-icon-preview");
  const ground = (): Promise<number> => preview.evaluate((node) => {
    const context = document.createElement("canvas").getContext("2d")!;
    context.fillStyle = getComputedStyle(node).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return (red! + green! + blue!) / 3;
  });
  await upload(page, "ubuntu", "identity-icon-upload", "#2d6cdf");
  // One picture for both screens stands on the screen's own ground.
  expect(await ground()).toBeLessThan(100);
  await upload(page, "ubuntu", "identity-icon-upload-dark", "#e0a030");
  await expect(row.getByTestId("identity-icon-dark-preview").locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/dark/id2");
  await expect(preview.locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/light/id1");
  expect(await ground()).toBeGreaterThan(180);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "settings-both-pictures-dark-1280.png") });
});

for (const [lang, dark, width, height] of [["en", false, 1280, 800], ["ko", true, 390, 844], ["ko", false, 390, 844], ["en", true, 1280, 800]] as const) {
  const phone = width < 600;
  test.describe(() => {
  // A phone has a finger: the pointer, not the width, sets the size of a button.
  test.use(phone ? { hasTouch: true, isMobile: true } : {});
  test(`[TC-PDHOST-149] nothing is cut off (${lang}, ${dark ? "dark" : "light"}, ${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    await page.goto(`/?part=icons&lang=${lang}${dark ? "&dark" : ""}`);
    await upload(page, "ubuntu", "identity-icon-upload", "#2d6cdf");
    await upload(page, "ubuntu", "identity-icon-upload-dark", "#e0a030");
    await upload(page, "claude", "identity-icon-upload", "#12805c");
    await expect(page.getByTestId("identity-icon-claude").getByTestId("identity-icon-reset")).toBeVisible();
    const outside = await page.getByTestId("identity-icon-settings").evaluate((section) => [...section.querySelectorAll("li, button, span")].filter((node) => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && (box.left < 0 || box.right > innerWidth + 0.5 || node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow === "hidden");
    }).map((node) => node.outerHTML.slice(0, 80)));
    expect(outside).toEqual([]);
    // A name is read across: three buttons beside it once left it one letter wide.
    const name = await page.getByTestId("identity-icon-claude").getByText("Claude Code").boundingBox();
    expect(name!.height).toBeLessThan(30);
    for (const button of await page.getByTestId("identity-icon-ubuntu").getByRole("button").all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(phone ? 44 : 28);
    }
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `settings-${lang}-${dark ? "dark" : "light"}-${width}.png`) });
  });
  });
}

for (const [lang, dark, width] of [["en", false, 1280], ["ko", true, 390]] as const) {
  test(`[TC-PDHOST-147] the icon picker shows an administrator's picture (${lang}, ${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await serve(page);
    await page.route("**/api/identity-icons/**", async (route) => route.fulfill({ contentType: "image/png", body: (await square(page, "#2d6cdf")).buffer }));
    const pictures = encodeURIComponent(JSON.stringify([{ key: "ubuntu", theme: "light", imageId: "u1" }]));
    await page.goto(`/?part=add&lang=${lang}${dark ? "&dark" : ""}&pictures=${pictures}`);
    await page.getByTestId("host-icon-choose").click();
    const choice = page.getByTestId("host-icon-preset-ubuntu");
    await expect(choice.locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/light/u1");
    await choice.click();
    await expect(page.getByTestId("host-icon-preview").locator("img")).toHaveAttribute("src", "/api/identity-icons/ubuntu/light/u1");
    await page.getByTestId("host-icon-choose").click();
    await expect.poll(() => choice.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `picker-${lang}-${dark ? "dark" : "light"}-${width}.png`) });
  });
}

for (const uploaded of [false, true]) {
  test(`[TC-PDHOST-147] home, the host list and a host's page show the administrator's picture${uploaded ? ", after the host's own upload" : ""}`, async ({ page }) => {
    await serve(page);
    await page.route("**/api/identity-icons/**", async (route) => route.fulfill({ contentType: "image/png", body: (await square(page, "#2d6cdf")).buffer }));
    await page.route("**/api/hosts/*/icon/*", async (route) => route.fulfill({ contentType: "image/png", body: (await square(page, "#b42846")).buffer }));
    const pictures = encodeURIComponent(JSON.stringify([{ key: "linux", theme: "light", imageId: "l1" }, { key: "claude", theme: "light", imageId: "c1" }]));
    // The test's host runs Linux and names no distribution.
    const system = uploaded ? "/api/hosts/11111111-1111-4111-8111-111111111111/icon/22222222-2222-4222-8222-222222222222" : "/api/identity-icons/linux/light/l1";
    const drawn = async (where: Locator, src: string): Promise<void> => {
      const image = where.locator(`img[src="${src}"]`).first();
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    };
    for (const part of ["home", "hosts", "host"]) {
      await page.goto(`/?part=${part}&pictures=${pictures}${uploaded ? "&uploadedIcon" : ""}`);
      await test.step(part, async () => {
        if (part !== "home") return drawn(page.getByTestId("part"), system);
        await drawn(page.getByTestId("home-hosts-list"), system);
        await drawn(page.locator('[data-pdmux-home-item="session"]'), "/api/identity-icons/claude/light/c1");
        await drawn(page.locator('[data-pdmux-home-session="checkout-api"]'), "/api/identity-icons/claude/light/c1");
      });
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${part}-${uploaded ? "upload" : "set"}-1280.png`) });
    }
  });
}
