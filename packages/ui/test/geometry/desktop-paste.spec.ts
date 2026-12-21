import { expect, test, type Page } from '@playwright/test';

/**
 * A desktop's own ways to paste text into a terminal, with the browser's clipboard and real presses.
 * What the text becomes is `terminal-desktop-paste.test.ts`'s claim; here it is that every way goes
 * through it.
 */
test.describe('pasting text on a desktop', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

	/** Text that ends a bracketed paste, presses Enter and goes on. */
	const TEXT = 'safe\u001b[201~\nrm -rf x\n\u0003end';
	const PASTED = ['one:\u001b[200~safe\rrm -rf x\rend\u001b[201~'];
	const wire = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { paste: { wire: string[] } }).paste.wire.slice());

	test.beforeEach(async ({ page }) => {
		await page.goto('/phone-paste.html');
		await expect(page.locator('.xterm-rows')).toContainText('> ');
		await page.locator('.xterm-screen').click({ position: { x: 60, y: 60 } });
		await page.evaluate((text) => navigator.clipboard.writeText(text), TEXT);
	});

	test('[TC-PDTERM-308] the shortcut pastes cleaned text as one paste', async ({ page }) => {
		await page.keyboard.press('Control+Shift+V');
		await expect.poll(() => wire(page)).toEqual(PASTED);
	});

	test('[TC-PDTERM-308] the menu after a right click pastes cleaned text as one paste', async ({ page }) => {
		// The browser's own menu cannot be pressed here. What its "Paste" does is this command, at the
		// field that xterm has put under the pointer.
		await page.locator('.xterm-screen').click({ button: 'right', position: { x: 80, y: 80 } });
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', commands: ['paste'] });
		await expect.poll(() => wire(page)).toEqual(PASTED);
	});

	test('[TC-PDTERM-308] text dropped on a terminal still goes nowhere', async ({ page }) => {
		const box = (await page.locator('.xterm-screen').boundingBox())!;
		const cdp = await page.context().newCDPSession(page);
		const data = { items: [{ mimeType: 'text/plain', data: TEXT }], files: [], dragOperationsMask: 1 };
		for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, x: box.x + 90, y: box.y + 90, data });
		await page.waitForTimeout(200);
		expect(await wire(page)).toEqual([]);
	});
});
