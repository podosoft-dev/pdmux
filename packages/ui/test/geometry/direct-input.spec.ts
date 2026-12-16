import { expect, test, type Page } from '@playwright/test';
import recordings from '../fixtures/iphone-korean-typing.json' with { type: 'json' };
import type { PhoneOptions, PhoneRow } from '../fixtures/phone-keyboard.js';

/**
 * Korean typed straight into the terminal on a phone, in a real browser with the real xterm: the
 * field is edited with the browser's own editing commands, and where the held character is drawn is
 * measured against the cursor. Measured with Playwright's bundled Chromium (headless, Linux); the
 * iPhone's own keyboard is in the recordings, not in this browser.
 */
test.describe('typing Korean into the terminal', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ hasTouch: true, isMobile: true });

	const shot = (name: string, fallback: string): string => (process.env.PDMUX_SHOTS ? `${process.env.PDMUX_SHOTS}/${name}` : fallback);
	interface Direct {
		wire: Record<string, string[]>;
		output: (slotId: string, text: string) => void;
		lose: (lost: boolean) => void;
		play: (rows: PhoneRow[], options?: PhoneOptions) => string[];
	}
	const rows = (name: keyof typeof recordings): PhoneRow[] => recordings[name] as PhoneRow[];
	/** The first syllable of the first recording. */
	const HAN = rows('basic').slice(0, 14);

	async function open(page: Page, query: string, size: { width: number; height: number }): Promise<void> {
		await page.setViewportSize(size);
		await page.goto(`/direct-input.html?${query}`);
		await page.locator('.xterm-rows').last().waitFor();
		await expect(page.locator('.xterm-rows').last()).toContainText('$');
	}
	/** A real tap on the terminal: what opens a phone's keyboard. */
	async function tap(page: Page, slotId: string): Promise<void> {
		await page.locator(`[data-pdmux-pane="${slotId}"] .xterm-screen`).tap({ position: { x: 60, y: 60 } });
		await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-pdmux-pane]')?.getAttribute('data-pdmux-pane'))).toBe(slotId);
	}
	/** A wheel over the terminal, which is what a finger's drag becomes there. */
	const scrollUp = (page: Page): Promise<void> =>
		page.locator('.xterm-screen').first().dispatchEvent('wheel', { deltaY: -400, deltaMode: 0, bubbles: true, cancelable: true, clientX: 60, clientY: 60 });
	const play = (page: Page, list: PhoneRow[], options: PhoneOptions = { native: true }): Promise<string[]> =>
		page.evaluate(([events, how]) => (globalThis as unknown as { direct: Direct }).direct.play(events, how), [list, options] as const);
	const wire = (page: Page, slotId: string): Promise<string[]> => page.evaluate((id) => (globalThis as unknown as { direct: Direct }).direct.wire[id]?.slice() ?? [], slotId);
	const output = (page: Page, slotId: string, text: string): Promise<void> => page.evaluate(([id, data]) => (globalThis as unknown as { direct: Direct }).direct.output(id, data), [slotId, text] as const);

	const lose = (page: Page, lost: boolean): Promise<void> => page.evaluate((next) => (globalThis as unknown as { direct: Direct }).direct.lose(next), lost);

	/** The held character's box in cells of the grid it is drawn on, and the cursor's cell. */
	const drawn = (page: Page) =>
		page.evaluate(() => {
			const mark = document.querySelector<HTMLElement>('.pdmux-unsent');
			const screen = mark?.parentElement;
			const cursor = screen?.querySelector<HTMLElement>('.xterm-cursor');
			const row = screen?.querySelector<HTMLElement>('.xterm-rows > div');
			if (!mark || !screen || !cursor || !row) return null;
			const [box, at, line] = [mark, cursor, row].map((node) => node.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
			const style = getComputedStyle(mark);
			const letters = getComputedStyle(row);
			return {
				text: mark.textContent,
				off: [Math.round(box.left - at.left) + 0, Math.round(box.top - at.top) + 0],
				wide: Math.round((box.width / at.width) * 10) / 10,
				high: Math.round(box.height - line.height),
				underlined: style.textDecorationLine,
				font: [style.fontFamily === letters.fontFamily, style.fontSize === letters.fontSize],
				onTop: document.elementsFromPoint(box.left + 2, box.top + 2).length > 0 && getComputedStyle(mark).visibility === 'visible',
				inside: box.left >= screen.getBoundingClientRect().left && box.right <= screen.getBoundingClientRect().right + 1,
			};
		});

	test('[TC-PDTERM-230] every recording arrives as finished text, with real edits of the field', async ({ page }) => {
		for (const [name, text] of [['basic', '한글 테스트'], ['moving', '안녕하세요 값이 없어요 닭은'], ['enter', '확인\r네'], ['mixed', 'ls 폴더 abc 12 끝'], ['erase', `한${'\u007f'.repeat(9)}\r\r\r${'\u007f'.repeat(9)}다시`]] as const) {
			await open(page, 'panes=1', { width: 390, height: 664 });
			await tap(page, 'p1');
			expect(await play(page, rows(name)), name).toEqual([]);
			await page.evaluate(() => (document.activeElement as HTMLElement).blur());
			expect((await wire(page, 'p1')).join(''), name).toBe(text);
		}
	});

	test('[TC-PDTERM-228] the held character is drawn on the cursor, underlined, and follows it', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await play(page, HAN);
		const right = { text: '한', off: [0, 0], wide: 2, high: 0, underlined: 'underline', font: [true, true], onTop: true, inside: true };
		await expect.poll(() => drawn(page)).toEqual(right);
		// Output moves the cursor: the held character goes with it.
		await output(page, 'p1', '\r\nmore output\r\n$ ');
		await expect.poll(() => drawn(page)).toEqual(right);
		// The next syllable sends it, and the shell's echo moves the cursor past it.
		await play(page, rows('basic').slice(14, 18));
		await expect.poll(() => drawn(page)).toEqual({ ...right, text: 'ㄱ' });
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		await expect(page.locator('.pdmux-unsent')).toHaveCount(0);
		await expect(page.locator('.xterm-rows')).toContainText('한ㄱ');
	});

	test('[TC-PDTERM-228] at the right edge it is drawn where the terminal will put it', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		const columns = await page.evaluate(() => {
			const screen = document.querySelector<HTMLElement>('.xterm-screen')!;
			return Math.round(screen.clientWidth / document.querySelector<HTMLElement>('.xterm-cursor')!.getBoundingClientRect().width);
		});
		// The cursor on the last column, one cell short of a Korean character.
		await output(page, 'p1', 'x'.repeat(columns - 3));
		await play(page, HAN);
		await expect.poll(async () => (await drawn(page))?.inside).toBe(true);
		const place = await drawn(page);
		expect(place!.off[0]).toBeLessThan(0);
		expect(place!.off[1]).toBeGreaterThan(0);
	});

	test('[TC-PDTERM-228] typing shows the row it goes to when the terminal was scrolled back', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await output(page, 'p1', `${Array.from({ length: 120 }, (_, at) => `line ${at}`).join('\r\n')}\r\n$ `);
		await expect(page.locator('.xterm-rows')).toContainText('line 119');
		await scrollUp(page);
		await expect(page.locator('.xterm-rows')).not.toContainText('line 119');
		await play(page, HAN);
		await expect(page.locator('.xterm-rows')).toContainText('line 119');
		await expect.poll(async () => (await drawn(page))?.off).toEqual([0, 0]);
	});

	test('[TC-PDTERM-228] a character kept through a lost connection stays at the cursor, under the notice', async ({ page }) => {
		for (const [name, query, width, height] of [
			['lost-390-dark', 'panes=1&dark', 390, 664],
			['lost-320-light', 'panes=1&theme=light', 320, 568],
		] as const) {
			await open(page, query, { width, height });
			await tap(page, 'p1');
			await play(page, HAN);
			await lose(page, true);
			await expect(page.locator('[data-pdmux-lost]')).toBeVisible();
			await page.waitForTimeout(250); // the notice fades in
			// Typed while there is nobody to send it to: it changes neither what is kept nor what is drawn.
			await play(page, rows('basic').slice(14, 28));
			await expect.poll(() => drawn(page)).toMatchObject({ text: '한', off: [0, 0], wide: 2, high: 0, inside: true });
			await page.waitForTimeout(400); // the shake of a refused key
			await page.screenshot({ path: shot(`${name}.png`, `test-results/direct-input-${name}.png`) });
			expect(await wire(page, 'p1')).toEqual([]);
			await lose(page, false);
			await expect(page.locator('.pdmux-unsent')).toHaveCount(0);
			expect(await wire(page, 'p1')).toEqual(['한']);
		}
	});

	test('[TC-PDTERM-225] a wheel the program asked for goes out after the held character', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await output(page, 'p1', '\u001b[?1000h\u001b[?1006h');
		await page.locator('.xterm.enable-mouse-events').waitFor();
		await output(page, 'p1', 'ready ');
		await play(page, HAN);
		await scrollUp(page);
		const sent = await wire(page, 'p1');
		expect(sent[0]).toBe('한');
		expect(sent.slice(1).join('')).toMatch(/^(?:\u001b\[<64;\d+;\d+M)+$/);
	});

	test('[TC-PDTERM-225] so do a tap the program asked for, and the arrows a wheel becomes in a full-screen program', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await output(page, 'p1', '\u001b[?1000h\u001b[?1006h');
		await page.locator('.xterm.enable-mouse-events').waitFor();
		await play(page, HAN);
		await page.locator('.xterm-screen').tap({ position: { x: 100, y: 100 } });
		await expect.poll(async () => (await wire(page, 'p1')).length).toBeGreaterThan(1);
		const tapped = await wire(page, 'p1');
		expect(tapped[0]).toBe('한');
		expect(tapped.slice(1).join('')).toMatch(/^(?:\u001b\[<0;\d+;\d+[Mm])+$/);

		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await output(page, 'p1', '\u001b[?1049hfull screen $ ');
		await expect(page.locator('.xterm-rows')).toContainText('full screen');
		await play(page, HAN);
		await scrollUp(page);
		const scrolled = await wire(page, 'p1');
		expect(scrolled[0]).toBe('한');
		expect(scrolled.slice(1).join('')).toMatch(/^(?:\u001b\[A)+$/);
	});

	test('[TC-PDTERM-225] in a split of four, each pane gets what was typed into it', async ({ page }) => {
		await open(page, 'panes=4', { width: 834, height: 700 });
		await tap(page, 'p2');
		await play(page, rows('basic'));
		await page.screenshot({ path: shot('split4.png', 'test-results/direct-input-split4.png') });
		await tap(page, 'p3');
		await play(page, HAN);
		await tap(page, 'p1');
		expect([await wire(page, 'p1'), (await wire(page, 'p2')).join(''), await wire(page, 'p3')]).toEqual([[], '한글 테스트', ['한']]);
	});

	test('[TC-PDTERM-233] a key of the row keeps the keyboard up and goes out after the held character', async ({ page }) => {
		await open(page, 'panes=1', { width: 390, height: 664 });
		await tap(page, 'p1');
		await play(page, HAN);
		const blurs = await page.evaluateHandle(() => {
			const seen: string[] = [];
			document.addEventListener('focusout', () => seen.push('left'), true);
			return seen;
		});
		await page.locator('[data-pdmux-key="esc"]').tap();
		expect(await wire(page, 'p1')).toEqual(['한', '\u001b']);
		await play(page, HAN);
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		expect(await wire(page, 'p1'), 'typing goes on in the terminal').toEqual(['한', '\u001b', '한']);
		expect(await blurs.jsonValue(), 'the field lost the keyboard only at the end').toEqual(['left']);
	});

	test('[TC-PDTERM-234] a tap is enough to type a line, and the terminal has all the height above the key row', async ({ page }) => {
		for (const [width, height] of [[320, 568], [390, 664], [834, 700]] as const) {
			await open(page, 'panes=1', { width, height });
			await tap(page, 'p1');
			await play(page, rows('enter'));
			expect((await wire(page, 'p1')).join('')).toBe('확인\r');
			const box = await page.locator('[data-pdmux-pane="p1"]').evaluate((pane) => {
				const [all, surface, keys] = [pane, pane.querySelector('[data-pdmux-surface]')!, pane.querySelector('[data-pdmux-keys]')!].map((node) => node.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
				return { gap: Math.round(keys.top - surface.bottom), below: Math.round(all.bottom - surface.bottom), fields: pane.querySelectorAll('input, form').length, font: parseFloat(getComputedStyle(pane.querySelector('.xterm-helper-textarea')!).fontSize) };
			});
			expect(box.fields, 'no input line').toBe(0);
			expect(box.font, 'under 16px an iPhone zooms the page when the field gets the keyboard').toBeGreaterThanOrEqual(16);
			expect(box.gap, `nothing between the terminal and the key row at ${width}x${height}`).toBe(0);
			// One row of 44px keys, its padding and the lines around it.
			expect(box.below).toBeLessThanOrEqual(56);
		}
	});

	test('pictures of a held character', async ({ page }) => {
		for (const [name, query, width, height] of [
			['320-light', 'panes=1&theme=light', 320, 568],
			['390-dark', 'panes=1&dark', 390, 664],
			['390-light', 'panes=1&theme=light', 390, 664],
			['834-dark', 'panes=1&dark', 834, 700],
		] as const) {
			await open(page, query, { width, height });
			await tap(page, 'p1');
			await play(page, rows('basic'));
			await expect(page.locator('.pdmux-unsent')).toHaveText('트');
			await page.screenshot({ path: shot(`${name}.png`, `test-results/direct-input-${name}.png`) });
		}
	});
});
