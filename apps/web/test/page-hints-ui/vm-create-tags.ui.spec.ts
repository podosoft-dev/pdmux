import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { serve } from "./server";

/** "Add host" → "Create a VM": the tags of the new host, as they are typed, refused and sent. */
interface Words { vm: { create: { tagsFormat: string; tagsProblem: Record<"space" | "long" | "many", string> } } }
const words = (lang: string): Words => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;
const CATALOG = { nodes: [], templates: [{ ref: { node: "node-1", vmid: 9001 }, name: "pdmux-base", tags: ["pdmux-template"] }], storages: [], bridges: [], pools: [] };

async function open(page: Page, lang: string): Promise<Record<string, unknown>[]> {
  const sent: Record<string, unknown>[] = [];
  await serve(page, { "GET /vm/providers/p1/catalog": CATALOG });
  await page.route("**/api/vm/machines", (route) => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    // Refused, so that the form stays: what it sent is what is looked at.
    return route.fulfill({ status: 503, json: { success: false, error: { code: "VM_PROVIDER_UNAVAILABLE", message: "x", statusCode: 503 } } });
  });
  await page.goto(`/?part=add&lang=${lang}`);
  await page.getByTestId("host-add-vm").click();
  await expect(page.getByTestId("vm-create-template")).toBeVisible();
  await page.getByTestId("vm-create-label").fill("Build box");
  return sent;
}

for (const [size, viewport] of Object.entries({ wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDVM-046] a new machine's host takes tags, or none, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const sent = await open(page, lang);
      const { tagsFormat, tagsProblem } = words(lang).vm.create;
      const field = page.getByTestId("vm-create-tags");
      const submit = page.getByTestId("vm-create-submit");
      await expect(page.getByText(tagsFormat)).toBeVisible();
      await expect(field).toHaveAccessibleDescription(tagsFormat);
      await submit.click();
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]).toMatchObject({ label: "Build box", tags: [] });

      await field.fill("worker, two words");
      const problem = page.getByTestId("vm-create-tags-problem");
      await expect(problem).toHaveText(tagsProblem.space.replace("{tag}", "two words"));
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(submit).toBeDisabled();
      const long = "x".repeat(60);
      await field.fill(long);
      await expect(problem).toHaveText(tagsProblem.long.replace("{tag}", long));
      // Nothing to wrap at in that tag: it still stays inside the form.
      const [text, form] = [await problem.boundingBox(), await page.getByTestId("vm-create").boundingBox()];
      expect(text!.x + text!.width).toBeLessThanOrEqual(form!.x + form!.width + 0.5);
      expect(await problem.evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
      if (process.env.SHOTS) {
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(process.env.SHOTS, `vm-tags-${size}-${lang}.png`) });
      }

      await field.fill("worker, gpu");
      await expect(problem).toHaveCount(0);
      await submit.click();
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1]).toMatchObject({ tags: ["worker", "gpu"] });
    });
  }
}
