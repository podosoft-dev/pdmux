import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

/** What the "sign-in ended" notice is held to wherever the hosts are listed, and the pictures of it. */
export const NOTICE_SIZES = [
  { width: 320, height: 568, touch: true },
  { width: 390, height: 844, touch: true },
  { width: 820, height: 1180, touch: true },
  { width: 1440, height: 900, touch: false },
] as const;
export const NOTICE_CASES = [
  { name: "signed-in", query: "signin=in", shown: false },
  { name: "signed-out-by-person", query: "signin=person", shown: false },
  { name: "ended", query: "signin=ended", shown: true },
  { name: "ended-long-list", query: "signin=ended&many", shown: true },
] as const;

export async function picture(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

/** The notice is drawn whole, its words and button apart, and the button is the thing under a press. */
export async function wholeAndPressable(page: Page, touch: boolean): Promise<void> {
  const notice = page.getByTestId("desktop-sign-in-ended");
  await expect(notice).toBeVisible();
  const seen = await notice.evaluate((element) => {
    const words = element.querySelector("p")!;
    const button = element.querySelector("button")!;
    const box = element.getBoundingClientRect();
    const text = words.getBoundingClientRect();
    const press = button.getBoundingClientRect();
    const under = document.elementFromPoint(press.x + press.width / 2, press.y + press.height / 2);
    // Whatever follows the notice in its column starts below it.
    const next = element.nextElementSibling?.getBoundingClientRect();
    return {
      inside: box.left >= 0 && box.right <= innerWidth + 0.5 && box.top >= 0 && box.bottom <= innerHeight + 0.5,
      cut: element.scrollHeight - element.clientHeight > 1 || words.scrollWidth - words.clientWidth > 1 || press.right > box.right + 0.5 || press.bottom > box.bottom + 0.5 || text.right > box.right + 0.5,
      apart: press.top >= text.bottom - 0.5,
      covered: !(under === button || button.contains(under)),
      overlapped: next ? next.top < box.bottom - 0.5 : false,
      height: press.height,
    };
  });
  expect(seen.inside, "the notice leaves the screen").toBe(true);
  expect(seen.cut, "something in the notice is cut off").toBe(false);
  expect(seen.apart, "the button lies over the words").toBe(true);
  expect(seen.covered, "something covers the button").toBe(false);
  expect(seen.overlapped, "the next block lies over the notice").toBe(false);
  if (touch) expect(seen.height, "a finger needs 44px").toBeGreaterThanOrEqual(44);
}

export async function press(page: Page): Promise<void> {
  await page.getByTestId("desktop-sign-in-again").click();
  await expect(page.locator("html")).toHaveAttribute("data-sign-in-asked", "true");
  await expect(page.getByTestId("desktop-login-dialog")).toBeVisible();
}
