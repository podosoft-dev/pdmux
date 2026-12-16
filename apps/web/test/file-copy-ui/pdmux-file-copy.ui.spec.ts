import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { FIXTURES, HANGUL_NAME } from "./fixtures";

/** The Korean catalogue, read as data (a JSON import needs an attribute under Playwright). */
const ko = JSON.parse(readFileSync(new URL("../../src/lib/i18n/catalogs/app/ko.json", import.meta.url), "utf8")) as { dash: { files: { copyAll: string } } };

/**
 * "Copy all" in the files dock's preview and in the viewer a terminal link opens, drawn by the real
 * components with the real stylesheet and a fake host (`Harness.svelte`, `fixtures.ts`), no server.
 * The clipboard is the browser's own: what a spec compares is what a paste would give.
 */
const ID = { dock: "file-preview-copy", viewer: "file-viewer-copy" } as const;
type Where = keyof typeof ID;
const BOTH: Where[] = ["dock", "viewer"];

async function grant(context: BrowserContext): Promise<void> {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
}

async function open(page: Page, where: Where, file: string, extra = ""): Promise<void> {
  // Only a file the app knows as text is read through the content route; a picture or a PDF is a URL the browser loads itself, and `.bin` has no preview.
  const read = /\.(txt|md|log)$/.test(file) ? page.waitForResponse((response) => response.url().includes("/files/content"), { timeout: 10_000 }) : null;
  await page.goto(`/?panel=${where === "dock" ? "dock" : "viewer"}&file=${encodeURIComponent(file)}${extra}`);
  await expect(page.getByTestId(where === "dock" ? "file-preview-close" : "file-viewer")).toBeVisible();
  await read;
}

/** What the clipboard holds before a copy that must leave it alone. */
const SEED = "SEED-BEFORE-COPY";
const seed = (page: Page): Promise<void> => page.evaluate((text) => navigator.clipboard.writeText(text), SEED);
/** The download requests the harness has seen, in order. */
const downloads = (page: Page): Promise<string[]> => page.evaluate(() => fetch("/__downloads").then((r) => r.json() as Promise<string[]>));

const clipboard = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText());

for (const where of BOTH) {
  test.describe(where, () => {
    test.beforeEach(async ({ context, page }) => {
      await grant(context);
      await page.request.get("/__downloads?reset=1");
    });

    test(`[TC-PDFILE-${where === "dock" ? "087" : "088"}] the ${where} copies the text of a file, without line numbers`, async ({ page }) => {
      await open(page, where, "plain.txt");
      await page.getByTestId(ID[where]).click();
      expect(await clipboard(page)).toBe(FIXTURES["plain.txt"]!.disk);
    });

    test(`[TC-PDFILE-089] ${where}: line breaks, blank lines and the final newline are as on disk`, async ({ page }) => {
      for (const name of ["plain.txt", "no-final-newline.txt", "blank-ends.txt", "unicode.txt", "empty.txt"]) {
        await open(page, where, name);
        await page.getByTestId(ID[where]).click();
        expect(await clipboard(page), name).toBe(FIXTURES[name]!.disk);
      }
    });

    test(`[TC-PDFILE-089] ${where}: a file with Windows line ends keeps them (the browser's own clipboard may rewrite them, so the bytes handed to it are compared)`, async ({ page }) => {
      await page.addInitScript(() => {
        const seen: string[] = [];
        (window as unknown as { __blobs: string[] }).__blobs = seen;
        const real = navigator.clipboard.write.bind(navigator.clipboard);
        navigator.clipboard.write = async (items: ClipboardItems): Promise<void> => {
          seen.push(await (await items[0]!.getType("text/plain")).text());
          return real(items);
        };
      });
      await open(page, where, "crlf.txt");
      await page.getByTestId(ID[where]).click();
      await expect(page.getByTestId(ID[where])).toHaveAttribute("data-copied", "true");
      expect(await page.evaluate(() => (window as unknown as { __blobs: string[] }).__blobs)).toEqual([FIXTURES["crlf.txt"]!.disk]);
      expect(FIXTURES["crlf.txt"]!.disk).toContain("\r\n");
    });

    test(`[TC-PDFILE-090] ${where}: a Markdown file copies its source, rendered or not`, async ({ page }) => {
      await open(page, where, "notes.md");
      // The rendered view is the one a Markdown file opens in; the source view is the other tab.
      await page.getByTestId(ID[where]).click();
      expect(await clipboard(page)).toBe(FIXTURES["notes.md"]!.disk);
      await page.getByRole("tab", { name: "Source" }).click();
      await page.getByTestId(ID[where]).click();
      expect(await clipboard(page)).toBe(FIXTURES["notes.md"]!.disk);
    });

    test(`[TC-PDFILE-091] ${where}: the button says Copied for a moment and goes back`, async ({ page }) => {
      await open(page, where, "plain.txt");
      const button = page.getByTestId(ID[where]);
      await expect(button).toHaveAttribute("aria-label", "Copy all");
      await button.click();
      await expect(button).toHaveAttribute("data-copied", "true");
      await expect(button).toHaveAttribute("aria-label", "Copied");
      await expect(button).not.toHaveAttribute("data-copied", "true", { timeout: 4000 });
      await expect(button).toHaveAttribute("aria-label", "Copy all");
    });

    test(`[TC-PDFILE-092] ${where}: when the browser refuses, a sentence says so and nothing says Copied`, async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) }, configurable: true });
        document.execCommand = () => false;
      });
      await open(page, where, "plain.txt");
      const button = page.getByTestId(ID[where]);
      await button.click();
      await expect(page.getByText("Could not copy. Select the text and copy it yourself.")).toBeVisible();
      await expect(button).not.toHaveAttribute("data-copied", "true");
    });

    test(`[TC-PDFILE-093] ${where}: without the clipboard API (plain http) the text still goes out`, async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
        const taken: string[] = [];
        (window as unknown as { __taken: string[] }).__taken = taken;
        document.execCommand = (command: string) => {
          if (command === "copy") taken.push((document.querySelector("textarea") as HTMLTextAreaElement | null)?.value ?? "");
          return command === "copy";
        };
      });
      await open(page, where, "plain.txt");
      await page.getByTestId(ID[where]).click();
      await expect(page.getByTestId(ID[where])).toHaveAttribute("data-copied", "true");
      expect(await page.evaluate(() => (window as unknown as { __taken: string[] }).__taken)).toEqual([FIXTURES["plain.txt"]!.disk]);
    });

    test(`[TC-PDFILE-094] ${where}: a picture, a PDF, sound and video have no button`, async ({ page }) => {
      for (const name of ["pic.png", "paper.pdf", "sound.wav", "clip.webm"]) {
        await open(page, where, name);
        await expect(page.getByTestId(ID[where]), name).toHaveCount(0);
      }
      // The same page does have it for a text file, so the count above is not an empty page.
      await open(page, where, "plain.txt");
      await expect(page.getByTestId(ID[where])).toHaveCount(1);
    });

    test(`[TC-PDFILE-095] ${where}: a binary file and a file that could not be read have no button`, async ({ page }) => {
      for (const name of ["bundle.bin", "binary.txt", "locked.txt"]) {
        await open(page, where, name);
        await expect(page.getByTestId(ID[where]), name).toHaveCount(0);
      }
    });

    test(`[TC-PDFILE-096] ${where}: a file the preview read only the start of is copied whole, whichever way it was cut`, async ({ page }) => {
      for (const name of ["huge.log", "wide.log", "crlf.txt"]) {
        await open(page, where, name);
        await page.getByTestId(ID[where]).click();
        await expect(page.getByTestId(ID[where])).toHaveAttribute("data-copied", "true");
        expect(await clipboard(page), name).toBe(FIXTURES[name]!.disk);
      }
      // The old sentence ("only the part shown") is not said any more.
      await expect(page.getByText("Copied only the part shown")).toHaveCount(0);
    });

    test(`[TC-PDFILE-097] ${where}: while the file comes the button shows it, and more taps send no more requests`, async ({ page }) => {
      await open(page, where, "slow.log");
      const button = page.getByTestId(ID[where]);
      await button.click();
      await expect(button).toHaveAttribute("data-copying", "true");
      await expect(button).toHaveAttribute("aria-busy", "true");
      await button.click();
      await button.click();
      await expect(button).toHaveAttribute("data-copied", "true", { timeout: 6000 });
      expect(await clipboard(page)).toBe(FIXTURES["slow.log"]!.disk);
      expect((await downloads(page)).filter((url) => url.includes("path=slow.log"))).toHaveLength(1);
    });

    test(`[TC-PDFILE-098] ${where}: opening another file or closing the panel drops the copy and leaves the clipboard alone`, async ({ page }) => {
      await open(page, where, "slow.log");
      await seed(page);
      await page.getByTestId(ID[where]).click();
      await expect(page.getByTestId(ID[where])).toHaveAttribute("data-copying", "true");
      if (where === "dock") {
        await page.evaluate(() => (window as unknown as { __files: { select(n: string, m: string): void } }).__files.select("other.log", "single"));
        await expect(page.getByTestId(ID[where])).not.toHaveAttribute("data-copying", "true");
      } else {
        await page.keyboard.press("Escape");
        await expect(page.getByTestId(ID[where])).toHaveCount(0);
      }
      await page.waitForTimeout(2200);
      expect(await clipboard(page)).toBe(SEED);
      await expect(page.getByText(/Could not|ready|too large/)).toHaveCount(0);
    });

    test(`[TC-PDFILE-099] ${where}: a host that fails at the start or drops half way copies nothing and says why`, async ({ page }) => {
      for (const name of ["fail-start.log", "fail-mid.log"]) {
        await open(page, where, name);
        await seed(page);
        await page.getByTestId(ID[where]).click();
        await expect(page.getByText("Could not read the whole file, so nothing was copied.").first()).toBeVisible();
        await expect(page.getByTestId(ID[where])).not.toHaveAttribute("data-copied", "true");
        expect(await clipboard(page), name).toBe(SEED);
        await page.evaluate(() => document.querySelectorAll("[data-sonner-toast]").forEach((el) => el.remove()));
      }
    });

    test(`[TC-PDFILE-100] ${where}: a file past the cap is not fetched; the sentence names its size and points to download`, async ({ page }) => {
      await open(page, where, "too-big.log");
      await seed(page);
      await page.getByTestId(ID[where]).click();
      await expect(page.getByText("This file is 30 MB, too large to copy here. Download it instead.")).toBeVisible();
      expect(await clipboard(page)).toBe(SEED);
      expect((await downloads(page)).filter((url) => url.includes("too-big.log"))).toHaveLength(0);
    });

    test(`[TC-PDFILE-101] ${where}: the clipboard is handed the file's text inside the tap, as a promise`, async ({ page }) => {
      await page.addInitScript(() => {
        const calls: { items: number; type: string; sameTurn: boolean }[] = [];
        (window as unknown as { __writes: typeof calls }).__writes = calls;
        const real = navigator.clipboard.write.bind(navigator.clipboard);
        navigator.clipboard.write = (items: ClipboardItems): Promise<void> => {
          calls.push({ items: items.length, type: items[0]?.types.join(",") ?? "", sameTurn: !!(navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive });
          return real(items);
        };
      });
      await open(page, where, "huge.log");
      await page.getByTestId(ID[where]).click();
      await expect(page.getByTestId(ID[where])).toHaveAttribute("data-copied", "true");
      const writes = await page.evaluate(() => (window as unknown as { __writes: { items: number; type: string; sameTurn: boolean }[] }).__writes);
      expect(writes).toEqual([{ items: 1, type: "text/plain", sameTurn: true }]);
      expect(await clipboard(page)).toBe(FIXTURES["huge.log"]!.disk);
    });

    test(`[TC-PDFILE-102] ${where}: where the text cannot be put out at once, it waits and one more tap copies it`, async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
        const taken: string[] = [];
        (window as unknown as { __taken: string[]; __allow: boolean }).__taken = taken;
        (window as unknown as { __allow: boolean }).__allow = false;
        document.execCommand = (command: string) => {
          if (command !== "copy" || !(window as unknown as { __allow: boolean }).__allow) return false;
          taken.push((document.querySelector("textarea") as HTMLTextAreaElement | null)?.value ?? "");
          return true;
        };
      });
      await open(page, where, "huge.log");
      const button = page.getByTestId(ID[where]);
      await button.click();
      await expect(page.getByText("The whole file is ready. Tap once more to copy it.")).toBeVisible();
      await expect(button).toHaveAttribute("data-ready", "true");
      await expect(button).not.toHaveAttribute("data-copied", "true");
      await page.evaluate(() => { (window as unknown as { __allow: boolean }).__allow = true; });
      await button.click();
      await expect(button).toHaveAttribute("data-copied", "true");
      expect(await page.evaluate(() => (window as unknown as { __taken: string[] }).__taken)).toEqual([FIXTURES["huge.log"]!.disk]);
      expect((await downloads(page)).filter((url) => url.includes("path=huge.log"))).toHaveLength(1);
    });
  });
}

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ context }) => grant(context));

  for (const where of BOTH) {
    test(`[TC-PDWEB-461] the ${where}'s copy button is at least 44px each way on a phone, like its neighbours`, async ({ page }) => {
      await open(page, where, "plain.txt");
      const box = (await page.getByTestId(ID[where]).boundingBox())!;
      expect(Math.round(box.width), "width").toBeGreaterThanOrEqual(44);
      expect(Math.round(box.height), "height").toBeGreaterThanOrEqual(44);
      expect(box.x + box.width, "inside the screen").toBeLessThanOrEqual(390);
    });
  }
});

test("[TC-PDWEB-462] the button is named in English and in Korean", async ({ page, context }) => {
  await grant(context);
  await open(page, "viewer", "plain.txt");
  await expect(page.getByTestId(ID.viewer)).toHaveAttribute("aria-label", "Copy all");
  await open(page, "viewer", "plain.txt", "&lang=ko");
  await expect(page.getByTestId(ID.viewer)).toHaveAttribute("aria-label", ko.dash.files.copyAll);
});

test("[TC-PDFILE-103] a file in the temporary folder and a path with spaces and Hangul are fetched whole, by the same route", async ({ page, context }) => {
  await grant(context);
  await page.request.get("/__downloads?reset=1");
  await open(page, "viewer", "huge.log", "&temp=1");
  await page.getByTestId(ID.viewer).click();
  await expect(page.getByTestId(ID.viewer)).toHaveAttribute("data-copied", "true");
  expect(await clipboard(page)).toBe(FIXTURES["huge.log"]!.disk);
  const name = HANGUL_NAME;
  await open(page, "dock", name);
  await page.getByTestId(ID.dock).click();
  await expect(page.getByTestId(ID.dock)).toHaveAttribute("data-copied", "true");
  expect(await clipboard(page)).toBe(FIXTURES[name]!.disk);
  const seen = await downloads(page);
  expect(seen.some((url) => url.includes("path=huge.log") && url.includes("root=temp"))).toBe(true);
  expect(seen.some((url) => url.includes(`path=${encodeURIComponent(name)}`) && !url.includes("root=temp"))).toBe(true);
});
