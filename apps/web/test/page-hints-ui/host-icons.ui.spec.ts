import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

const host = "11111111-1111-4111-8111-111111111111";
const image = "22222222-2222-4222-8222-222222222222";
const catalog = { nodes: [], templates: [{ ref: { node: "node-1", vmid: 9001 }, name: "pdmux-base", tags: ["pdmux-template"] }], storages: [], bridges: [], pools: [] };

async function setup(page: Page): Promise<Record<string, unknown>[]> {
  await serve(page, { "GET /vm/providers/p1/catalog": catalog });
  const sent: Record<string, unknown>[] = [];
  for (const path of ["hosts", `hosts/${host}`, "vm/machines"]) {
    await page.route(`**/api/${path}`, (route) => {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      // Keep the form open after each mutation so the next choice can be inspected.
      return route.fulfill({ status: 503, json: { success: false, error: { code: "UNAVAILABLE", message: "Unavailable", statusCode: 503 } } });
    });
  }
  return sent;
}

async function picture(page: Page, type = "image/png", width = 180): Promise<Buffer> {
  const url = await page.evaluate(({ type, width }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = 96;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#16784c";
    context.fillRect(0, 0, width, 96);
    context.fillStyle = "#fff";
    context.fillRect(24, 24, 48, 48);
    return canvas.toDataURL(type);
  }, { type, width });
  return Buffer.from(url.split(",")[1]!, "base64");
}

test("[TC-PDHOST-134] registration keeps automatic detection or sends only the selected preset", async ({ page }) => {
  const sent = await setup(page);
  await page.goto("/?part=add");
  await page.getByTestId("host-label").fill("Build box");
  await page.getByTestId("host-icon-choose").click();
  await page.getByTestId("host-icon-preset-ubuntu").click();
  await expect(page.getByTestId("host-icon-preview")).toContainText("Ubuntu");
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "icons-add.png") });
  await page.getByTestId("host-save").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ iconMode: "preset", iconKey: "ubuntu" });
  expect(sent[0]).not.toHaveProperty("iconImage");
  await page.getByTestId("host-icon-auto").click();
  await page.getByTestId("host-save").click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).not.toHaveProperty("iconMode");
});

test("[TC-PDHOST-134] editing preserves an existing picture until the user requests a reset", async ({ page }) => {
  const sent = await setup(page);
  const png = await picture(page);
  await page.route(`**/api/hosts/${host}/icon/${image}`, (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.goto("/?part=edit&uploadedIcon");
  const preview = page.getByTestId("host-icon-preview");
  await expect(preview.locator("img")).toHaveAttribute("src", `/api/hosts/${host}/icon/${image}`);
  await page.getByTestId("host-save").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).not.toHaveProperty("iconMode");
  await page.getByTestId("host-icon-auto").click();
  await expect(preview).toContainText("Linux");
  await page.getByTestId("host-save").click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ iconMode: "auto" });
  expect(sent[1]).not.toHaveProperty("iconImage");
  expect(sent[1]).not.toHaveProperty("iconKey");
});

test("[TC-PDHOST-134] VM creation converts uploaded raster files to a square PNG before submitting", async ({ page }) => {
  const sent = await setup(page);
  await page.goto("/?part=add&lang=ko");
  await page.getByTestId("host-add-vm").click();
  await page.getByTestId("vm-create-label").fill("Build box");
  const file = page.getByTestId("host-icon-file");
  for (const mimeType of ["image/png", "image/jpeg", "image/webp"]) {
    const data = await picture(page, mimeType);
    await file.setInputFiles({ name: "icon." + mimeType.slice(6), mimeType, buffer: data });
    const img = page.getByTestId("host-icon-preview").locator("img");
    await expect(img).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect.poll(() => img.evaluate((node: HTMLImageElement) => [node.naturalWidth, node.naturalHeight])).toEqual([128, 128]);
  }
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "icons-vm.png") });
  await page.getByTestId("vm-create-submit").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ iconMode: "upload", iconImage: expect.stringMatching(/^data:image\/png;base64,/) });
  expect(sent[0]).not.toHaveProperty("iconKey");
});

test("[TC-PDHOST-134] rejects SVG, disguised files, oversized files and oversized sides before changing the icon", async ({ page }) => {
  await setup(page);
  await page.goto("/?part=edit");
  const file = page.getByTestId("host-icon-file");
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" />');
  const inputs = [
    { name: "icon.svg", mimeType: "image/svg+xml", buffer: svg },
    { name: "icon.png", mimeType: "image/png", buffer: svg },
    { name: "icon.png", mimeType: "image/png", buffer: Buffer.alloc(2 * 1024 * 1024 + 1) },
    { name: "icon.png", mimeType: "image/png", buffer: await picture(page, "image/png", 4097) },
  ];
  for (const item of inputs) {
    await file.setInputFiles(item);
    await expect(page.getByTestId("host-icon-error")).toBeVisible();
    await expect(page.getByTestId("host-icon-preview")).toContainText("Linux");
    await page.getByTestId("host-icon-auto").click();
    await expect(page.getByTestId("host-icon-error")).toHaveCount(0);
  }
});

for (const lang of ["en", "ko"]) {
  test.describe(lang, () => {
    test.use({ hasTouch: true });
    test("[TC-PDHOST-136] the picker fits a phone and a wide edit panel in both themes", async ({ page }) => {
      await setup(page);
      for (const [width, theme] of [[320, "light"], [390, "dark"], [1200, "light"], [1200, "dark"]] as const) {
        await page.setViewportSize({ width, height: 860 });
        await page.goto(`/?part=edit&lang=${lang}${theme === "dark" ? "&dark" : ""}`);
        const picker = page.getByTestId("host-icon-picker");
        await page.getByTestId("host-icon-choose").click();
        await expect(page.getByTestId("host-icon-preset-laptop")).toBeVisible();
        const assets = picker.locator('img[src^="/identity/"]');
        await expect.poll(() => assets.evaluateAll((items) => items.length > 0 && items.every((item) => (item as HTMLImageElement).naturalWidth > 0))).toBe(true);
        const broken = await picker.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          const boxes = [...node.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
          return boxes.some((r, i) => r.width < 43.5 || r.height < 43.5 || r.left < bounds.left - 0.5 || r.right > bounds.right + 0.5 ||
            boxes.slice(0, i).some((b) => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top)) ||
            bounds.right > innerWidth || node.scrollWidth > node.clientWidth;
        });
        expect(broken).toBe(false);
        if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `icons-${lang}-${width}-${theme}.png`) });
      }
    });
  });
}
