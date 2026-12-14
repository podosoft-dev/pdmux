import { expect, type Page } from "@playwright/test";

/**
 * Advance the page's fake clock until `check` holds, instead of waiting out a real timer.
 *
 * Install the clock (`page.clock.install()`) BEFORE the first navigation: a timer the page
 * scheduled earlier is a real one, and `runFor` cannot fire it. After install, time still
 * flows by itself; `runFor` only adds to it. A product timer is usually rescheduled when
 * the previous answer lands, so one big jump can run ahead of the next timer; small steps
 * until the condition holds cannot. `check` should use a short assertion timeout of its
 * own (a few hundred milliseconds): the ceiling for the whole wait is `timeout`.
 */
export async function tickUntil(
  page: Page,
  check: () => Promise<unknown>,
  { step = 1_000, timeout = 12_000 }: { step?: number; timeout?: number } = {},
): Promise<void> {
  await expect(async () => {
    await page.clock.runFor(step);
    await check();
  }).toPass({ timeout, intervals: [50, 100, 250] });
}
