import { expect, test } from '@playwright/test';
import korean from '../../../../apps/web/src/lib/i18n/catalogs/app/ko.json' with { type: 'json' };

/** The longest line the cover holds: it says why the terminal ended and what to do, and has to fit the smallest pane. */
test.describe('[TC-PDWEB-479] a pane whose person lost access', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	// The pane header screen is two panes wide (`w` each), and shows one of them over the whole of it here.
	for (const [name, url, width, height, scheme] of [
		['desktop-split4', '/?ended=ko', 1440, 900, 'light'],
		['desktop-split9', '/?ended=ko&split=split9', 1440, 900, 'light'],
		['phone', '/?screen=panehead&w=194&ended=ko', 390, 844, 'light'],
		['phone-dark', '/?screen=panehead&w=194&ended=ko&scheme=dark&theme=dracula', 390, 844, 'dark'],
		['small-phone', '/?screen=panehead&w=159&ended=ko', 320, 568, 'light'],
	] as const) {
		test(`says so whole, inside the pane (${name})`, async ({ page }, testInfo) => {
			await page.emulateMedia({ colorScheme: scheme });
			await page.setViewportSize({ width, height });
			await page.goto(url);
			await page.waitForSelector('[data-pdmux-lost]');
			const panes = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-pdmux-pane]')]
				.filter((pane) => !pane.hidden && pane.offsetWidth > 0)
				.map((pane) => {
					const body = pane.querySelector('.pdmux-pane-body')!.getBoundingClientRect();
					const text = pane.querySelector<HTMLElement>('.pdmux-pane-lost-text')!;
					const box = text.getBoundingClientRect();
					return {
						words: text.textContent?.trim(),
						onScreen: body.left >= 0 && body.right <= window.innerWidth,
						inside: box.left >= body.left && box.right <= body.right && box.top >= body.top && box.bottom <= body.bottom,
						cut: text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1,
					};
				}));
			await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
			expect(panes.length).toBeGreaterThan(0);
			for (const pane of panes) expect(pane).toEqual({ words: korean.pdmux.pane.accessEnded, onScreen: true, inside: true, cut: false });
		});
	}
});
