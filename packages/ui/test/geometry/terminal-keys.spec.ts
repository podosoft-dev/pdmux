import { expect, test, type Page } from '@playwright/test';

/**
 * The phone's key row, drawn by the real stylesheet in a real engine, at the widths the row has
 * to serve: the narrowest supported phone, a common phone, an unfolded foldable's pane, and a
 * pane wide enough for every page. jsdom lays nothing out, so what a width does to the number of
 * pages, the key sizes and the clipping of a word can only be answered here.
 *
 * Measured with Playwright's bundled Chromium (headless, dpr 1, Linux).
 */
test.describe('terminal key row', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ hasTouch: true });

	const SHOT = process.env.PDMUX_SHOTS;
	const shot = (name: string, fallback: string): string => (SHOT ? `${SHOT}/${name}` : fallback);

	async function open(page: Page, width: number, dark: boolean): Promise<void> {
		await page.setViewportSize({ width: Math.max(width, 320), height: 200 });
		await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
		await page.goto(`/keys.html?w=${width}${dark ? '&dark' : ''}`);
		await page.locator('[data-pdmux-keys]').waitFor();
		// The row measures itself after mount; the page count settles on the next frame.
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	}

	async function probe(page: Page) {
		return page.locator('[data-pdmux-keys]').evaluate((row) => {
			const box = row.getBoundingClientRect();
			const cells = [...row.querySelectorAll<HTMLElement>('button')].map((button) => {
				const rect = button.getBoundingClientRect();
				const label = button.dataset.pdmuxKey ?? 'page';
				// A word wider than its cell is clipped or overlaps its neighbour.
				const range = document.createRange();
				range.selectNodeContents(button);
				const text = range.getBoundingClientRect();
				return {
					key: label,
					left: rect.left,
					right: rect.right,
					top: rect.top,
					width: rect.width,
					height: rect.height,
					faceWidth: button.querySelector('svg') ? 0 : text.width,
					scrollWidth: button.scrollWidth,
					clientWidth: button.clientWidth,
				};
			});
			const style = getComputedStyle(row);
			return {
				width: box.width,
				scrollWidth: (row as HTMLElement).scrollWidth,
				clientWidth: (row as HTMLElement).clientWidth,
				padding: [style.paddingLeft, style.paddingRight].map(parseFloat),
				gap: parseFloat(style.columnGap),
				tops: [...new Set(cells.map((cell) => Math.round(cell.top)))],
				pages: (row as HTMLElement).dataset.pdmuxKeysets?.split(' ') ?? [],
				cells,
			};
		});
	}

	for (const dark of [false, true]) {
		// Every key is 44px wide, except where even one page cannot give it: eight cells at 320px.
		for (const [width, pages, button, narrowest] of [
			[320, 1, true, 35],
			[390, 1, true, 44],
			[834, 2, true, 44],
			[1100, 3, false, 44],
		] as const) {
			test(`[TC-PDTERM-237] ${width}px shows ${pages} page${pages > 1 ? 's' : ''}, every key at least ${narrowest}px wide and 44px tall, ${dark ? 'dark' : 'light'}`, async ({ page }, testInfo) => {
				await open(page, width, dark);
				const row = await probe(page);

				expect(row.pages, `pages at ${width}px`).toHaveLength(pages);
				expect(row.tops, `the row wrapped onto ${row.tops.length} lines`).toHaveLength(1);
				expect(row.scrollWidth, 'the row overflows its box').toBeLessThanOrEqual(row.clientWidth);
				expect(row.cells.some((cell) => cell.key === 'page'), 'the page button').toBe(button);
				expect(row.cells.length).toBe(pages * 7 + (button ? 1 : 0));
				if (button) expect(row.cells.at(-1)?.key, 'the page button is not last').toBe('page');

				for (const cell of row.cells) {
					expect(cell.height, `${cell.key} height`).toBeGreaterThanOrEqual(44);
					expect(cell.width, `${cell.key} width at ${width}px`).toBeGreaterThanOrEqual(narrowest);
					// The face fits inside the cell: no clipped word.
					expect(cell.faceWidth, `${cell.key} face is wider than its cell`).toBeLessThanOrEqual(cell.width - 2 + 0.5);
				}
				const shiftTab = row.cells.find((cell) => cell.key === 'shiftTab');
				expect(shiftTab, 'Shift+Tab').toBeDefined();
				// The cells tile the row: no overlap, gaps of 4px.
				for (let index = 1; index < row.cells.length; index += 1) {
					const gap = row.cells[index]!.left - row.cells[index - 1]!.right;
					expect(Math.abs(gap - row.gap), `gap before ${row.cells[index]!.key}`).toBeLessThanOrEqual(0.6);
				}

				const file = `keys-${width}-${dark ? 'dark' : 'light'}.png`;
				await page.locator('[data-pdmux-keys]').screenshot({ path: shot(file, testInfo.outputPath(file)) });
			});
		}
	}

	for (const width of [320, 390]) {
		test(`[TC-PDTERM-237] every page's words fit their keys at ${width}px`, async ({ page }, testInfo) => {
			await open(page, width, false);
			for (const id of ['main', 'control', 'move']) {
				const row = await probe(page);
				expect(row.pages).toEqual([id]);
				for (const cell of row.cells) {
					expect(cell.faceWidth, `${cell.key} on ${id} is wider than its cell`).toBeLessThanOrEqual(cell.width - 2 + 0.5);
					expect(cell.scrollWidth, `${cell.key} on ${id} is clipped`).toBeLessThanOrEqual(cell.clientWidth);
				}
				const file = `keys-${width}-page-${id}.png`;
				await page.locator('[data-pdmux-keys]').screenshot({ path: shot(file, testInfo.outputPath(file)) });
				await page.locator('[data-pdmux-keyset-next]').tap();
			}
		});
	}

	test('[TC-PDTERM-237] an 834px pane turns from two pages to the third, and wraps', async ({ page }) => {
		await open(page, 834, false);
		const first = await probe(page);
		expect(first.pages).toEqual(['main', 'control']);
		await page.locator('[data-pdmux-keyset-next]').tap();
		const second = await probe(page);
		expect(second.pages).toEqual(['move']);
		expect(second.tops).toHaveLength(1);
		await page.locator('[data-pdmux-keyset-next]').tap();
		expect((await probe(page)).pages).toEqual(['main', 'control']);
	});

	test('[TC-PDTERM-237] a resize keeps the page that was showing', async ({ page }) => {
		await open(page, 320, false);
		await page.locator('[data-pdmux-keyset-next]').tap();
		expect((await probe(page)).pages).toEqual(['control']);
		await page.setViewportSize({ width: 834, height: 200 });
		await page.locator('#app').evaluate((node) => ((node as HTMLElement).style.width = '834px'));
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		expect((await probe(page)).pages).toContain('control');
		await page.locator('#app').evaluate((node) => ((node as HTMLElement).style.width = '320px'));
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		expect((await probe(page)).pages).toEqual(['control']);
	});

	test('[TC-PDTERM-238] a held key stops when the row changes under the finger', async ({ page }) => {
		await open(page, 1100, false);
		const sent = (): Promise<string[]> => page.evaluate(() => (globalThis as unknown as { keysSent: string[] }).keysSent.slice());
		const box = (await page.locator('[data-pdmux-key="pageDown"]').boundingBox())!;
		const finger = await page.context().newCDPSession(page);
		await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
		await expect.poll(async () => (await sent()).length, 'it repeats while held').toBeGreaterThan(3);
		// The foldable is closed: the page with `pgdn` on it leaves the row, and the finger is still down.
		await page.locator('#app').evaluate((node) => ((node as HTMLElement).style.width = '390px'));
		await expect(page.locator('[data-pdmux-key="pageDown"]')).toHaveCount(0);
		const count = (await sent()).length;
		await page.waitForTimeout(500);
		expect(await sent(), 'it went on by itself').toHaveLength(count);
		await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		// And the row works as before.
		await page.locator('[data-pdmux-key="esc"]').tap();
		expect((await sent()).at(-1)).toBe('esc');
	});
});
