import { expect, test, type Page } from '@playwright/test';

/**
 * A program may ask for the mouse without SGR. xterm then raises each report apart from what a
 * person types, because from column 96 on its bytes are no text. The terminal is the real xterm.js
 * the product ships, clicked as a person clicks.
 */
type Mouse = { cols: number; text: string[]; reports: unknown[]; write(data: string): Promise<void>; cell(col: number, row: number): { x: number; y: number } };

const read = (page: Page): Promise<{ text: string[]; reports: unknown[] }> =>
	page.evaluate(() => {
		const { text, reports } = (window as unknown as { mouse: Mouse }).mouse;
		return { text: text.splice(0), reports: reports.splice(0) };
	});

async function click(page: Page, col: number, row: number): Promise<void> {
	const at = await page.evaluate(([c, r]) => (window as unknown as { mouse: Mouse }).mouse.cell(c, r), [col, row] as const);
	await page.mouse.click(at.x, at.y);
}

test.describe('[TC-PDTERM-280] a click for a program that asked for the mouse without SGR', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ viewport: { width: 2420, height: 420 } });

	test('[TC-PDTERM-280] leaves the terminal as a report with its own column, up to the last one there is', async ({ page }) => {
		await page.goto('/mouse-report.html');
		await page.waitForSelector('body[data-ready=true]');
		const write = (data: string): Promise<void> => page.evaluate((value) => (window as unknown as { mouse: Mouse }).mouse.write(value), data);
		expect(await page.evaluate(() => (window as unknown as { mouse: Mouse }).mouse.cols)).toBeGreaterThan(223);

		await write('\u001b[?1000h');
		for (const x of [1, 10, 95, 96, 223]) {
			await click(page, x, 5);
			// The press, and the release that names no button.
			expect(await read(page), `column ${x}`).toEqual({ text: [], reports: [{ button: 0, x, y: 5 }, { button: 3, x, y: 5 }] });
		}
		await click(page, 224, 5);
		expect(await read(page), 'past the last column').toEqual({ text: [], reports: [] });

		// With SGR the same click is text, as before, and not sent twice.
		await write('\u001b[?1006h');
		await click(page, 96, 5);
		expect(await read(page)).toEqual({ text: ['\u001b[<0;96;5M', '\u001b[<0;96;5m'], reports: [] });
	});
});
