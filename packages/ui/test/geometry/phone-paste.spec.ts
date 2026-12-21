import { expect, test, type CDPSession, type Page } from '@playwright/test';
import english from '../../../../apps/web/src/lib/i18n/catalogs/app/en.json' with { type: 'json' };
import korean from '../../../../apps/web/src/lib/i18n/catalogs/app/ko.json' with { type: 'json' };
import recordings from '../fixtures/iphone-korean-typing.json' with { type: 'json' };

/**
 * The phone's Paste key in a real browser: a finger made of touch events, the browser's own
 * clipboard, and the browser's own rules for who may read it and when. Nothing here stands in for
 * the clipboard; `terminal-paste.test.ts` does that for the answers a browser without a person in
 * front of it cannot give (a question that waits, a question turned away).
 *
 * ⚠ PLAYWRIGHT'S `evaluate` AND EVERY LOCATOR COUNT AS SOMETHING A PERSON DID, for five seconds. A
 * check just before the touch would hide exactly the mistake one test here is about, a read that
 * comes too early, so `rested` waits for that to pass, through a session of its own.
 *
 * Measured with Playwright's bundled Chromium (headless, Linux). Safari is checked by a person.
 */
test.describe('pasting on a phone', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ hasTouch: true, isMobile: true });

	const SHOT = process.env.PDMUX_SHOTS;
	const shot = async (page: Page, name: string): Promise<void> => {
		if (SHOT) await page.screenshot({ path: `${SHOT}/${name}.png` });
	};
	/** Phones, the narrowest first, and an unfolded foldable. */
	const SCREENS = [
		{ width: 320, height: 568 },
		{ width: 360, height: 740 },
		{ width: 390, height: 844 },
		{ width: 430, height: 932 },
		{ width: 834, height: 1112 },
	] as const;
	/** An iPhone's keyboard with its word bar, and what the app keeps above the terminal. */
	const KEYBOARD = 253 + 48;

	interface Seen {
		asked: { active: boolean; focused: boolean }[];
		paste: { wire: string[]; output: (text: string) => void; lose: (lost: boolean) => void; show: (session: string) => void; play: (rows: unknown[]) => string[] };
	}
	const wire = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as Seen).paste.wire.slice());
	const asked = (page: Page): Promise<Seen['asked']> => page.evaluate(() => (window as unknown as Seen).asked.slice());
	const key = (page: Page) => page.locator('[data-pdmux-key="paste"]');
	const panel = (page: Page) => page.locator('[data-pdmux-paste-panel]');
	const note = (page: Page) => page.locator('[data-pdmux-paste-note]');
	const bracketed = (text: string): string => `one:\u001b[200~${text}\u001b[201~`;

	type Size = { width: number; height: number };
	async function open(page: Page, { size = SCREENS[2] as Size, query = '', base = '' } = {}): Promise<void> {
		// What the browser is asked, and whether it would count as a person's action at that moment.
		await page.addInitScript(() => {
			const seen: Seen['asked'] = [];
			(window as unknown as Seen).asked = seen;
			for (const name of ['read', 'readText'] as const) {
				const own = globalThis.Clipboard?.prototype[name] as ((...args: unknown[]) => Promise<never>) | undefined;
				if (!own) continue;
				Object.defineProperty(Clipboard.prototype, name, {
					configurable: true,
					value(this: Clipboard, ...args: unknown[]) {
						seen.push({ active: navigator.userActivation.isActive, focused: document.hasFocus() });
						return own.apply(this, args);
					},
				});
			}
		});
		await page.setViewportSize(size);
		await page.goto(`${base}/phone-paste.html?${query}`);
		await expect(page.locator('.xterm-rows')).toContainText('> ');
		await expect(page.locator('[data-pdmux-keys]')).toBeVisible();
	}
	/** Turn to the page that has Paste, where one page at a time fits. */
	async function turn(page: Page): Promise<void> {
		if ((await key(page).count()) === 0) await page.locator('[data-pdmux-keyset-next]').tap();
		await expect(key(page)).toBeVisible();
	}

	const centre = async (page: Page, selector: string): Promise<{ x: number; y: number }> => {
		const box = (await page.locator(selector).boundingBox())!;
		return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	};
	const touch = (cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }): Promise<unknown> =>
		cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
	/** One press of a finger on the Paste key, lifted there or somewhere else. */
	async function press(page: Page, { lift, rested = false }: { lift?: { x: number; y: number }; rested?: boolean } = {}): Promise<void> {
		const at = await centre(page, '[data-pdmux-key="paste"]');
		const cdp = await page.context().newCDPSession(page);
		const active = async (): Promise<unknown> => (await cdp.send('Runtime.evaluate', { expression: 'navigator.userActivation.isActive' })).result.value;
		if (rested) await expect.poll(active, { timeout: 9000, message: 'what was done before still counts as a person acting' }).toBe(false);
		await touch(cdp, 'touchStart', at);
		await new Promise((done) => setTimeout(done, 120));
		if (lift) await touch(cdp, 'touchMove', lift);
		await touch(cdp, 'touchEnd');
		await cdp.detach();
	}
	const copy = (page: Page, text: string): Promise<void> => page.evaluate((value) => navigator.clipboard.writeText(value), text);
	/**
	 * The browser's own answer for this page, as its settings would give it.
	 *
	 * ⚠ The session is left open on purpose: closing it takes the setting back.
	 */
	async function setting(page: Page, state: 'granted' | 'denied', name = 'clipboard-read'): Promise<void> {
		const cdp = await page.context().newCDPSession(page);
		const { targetInfo } = await cdp.send('Target.getTargetInfo');
		const browser = await page.context().browser()!.newBrowserCDPSession();
		await browser.send('Browser.setPermission', {
			permission: { name },
			setting: state,
			origin: new URL(page.url()).origin,
			browserContextId: targetInfo.browserContextId,
		});
		await cdp.detach();
		expect(await page.evaluate((query) => navigator.permissions.query(query as never).then((status) => status.state), { name })).toBe(state);
	}

	const boxes = (page: Page) =>
		page.evaluate(() => {
			const box = (selector: string) => {
				const node = document.querySelector<HTMLElement>(selector);
				if (!node) return null;
				const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
				return { left, right, top, bottom, width, height, clipped: node.scrollWidth > node.clientWidth };
			};
			return {
				screen: { width: innerWidth, height: innerHeight, wide: document.documentElement.scrollWidth },
				row: box('[data-pdmux-keys]')!,
				terminal: box('[data-pdmux-surface]')!,
				panel: box('[data-pdmux-paste-panel]'),
				how: box('.pdmux-paste-how'),
				field: box('[data-pdmux-paste-field]'),
				close: box('[data-pdmux-paste-close]'),
				note: box('[data-pdmux-paste-note]'),
			};
		});

	for (const size of SCREENS) {
		test(`[TC-PDTERM-287] Paste stands first on its page and every cell fits at ${size.width}px`, async ({ page }) => {
			for (const [query, words] of [['', english], ['lang=ko', korean]] as const) {
				await open(page, { size, query });
				await turn(page);
				const row = await page.locator('[data-pdmux-keys]').evaluate((node) => {
					const edge = node.getBoundingClientRect();
					return {
						overflow: node.scrollWidth - node.clientWidth,
						cells: [...node.querySelectorAll<HTMLElement>('button')].map((button) => {
							const range = document.createRange();
							range.selectNodeContents(button);
							const [box, face] = [button.getBoundingClientRect(), (button.querySelector('svg') ?? range).getBoundingClientRect()];
							return {
								key: button.dataset.pdmuxKey ?? 'page',
								name: button.getAttribute('aria-label') ?? button.textContent,
								size: [box.width, box.height],
								inside: box.left >= edge.left && box.right <= edge.right && face.left >= box.left && face.right <= box.right && face.top >= box.top && face.bottom <= box.bottom,
							};
						}),
					};
				});
				const keys = row.cells.map((cell) => cell.key);
				const first = keys.indexOf('paste');
				expect(keys.slice(first, first + 7)).toEqual(['paste', 'tab', 'ctrlC', 'ctrlD', 'ctrlR', 'ctrlL', 'ctrlZ']);
				if (size.width < 600) expect(keys).toEqual(['paste', 'tab', 'ctrlC', 'ctrlD', 'ctrlR', 'ctrlL', 'ctrlZ', 'page']);
				expect(keys).not.toContain('delete');
				expect(row.cells[first]!.name).toBe(words.pdmux.keys.paste);
				expect(row.overflow).toBe(0);
				for (const cell of row.cells) {
					expect(cell.inside, `${cell.key} is clipped`).toBe(true);
					expect(cell.size[0], cell.key).toBeGreaterThanOrEqual(size.width === 320 ? 35 : size.width === 360 ? 40 : 43.5);
					expect(cell.size[1], cell.key).toBeGreaterThanOrEqual(43.5);
				}
				await shot(page, `keys-${size.width}-${query ? 'ko' : 'en'}`);
			}
		});

		test(`[TC-PDTERM-289] the panel stays on a ${size.width}px screen over the phone's keyboard and resizes nothing`, async ({ page }) => {
			for (const [query, height] of [['', size.height], ['', size.height - KEYBOARD], ['lang=ko', size.height - KEYBOARD]] as const) {
				await open(page, { size: { width: size.width, height }, query });
				await setting(page, 'denied');
				await turn(page);
				const before = await boxes(page);
				await press(page);
				await expect(panel(page)).toBeVisible();
				const now = await boxes(page);
				expect(now.screen.wide).toBeLessThanOrEqual(now.screen.width);
				expect([now.terminal.height, now.row.top], 'the terminal kept its size').toEqual([before.terminal.height, before.row.top]);
				for (const part of [now.panel!, now.how!, now.field!, now.close!]) {
					expect(part.left).toBeGreaterThanOrEqual(now.panel!.left);
					expect(part.right).toBeLessThanOrEqual(now.panel!.right);
					expect(part.top).toBeGreaterThanOrEqual(now.panel!.top);
					expect(part.bottom).toBeLessThanOrEqual(now.panel!.bottom);
					expect(part.clipped).toBe(false);
				}
				expect(now.panel!.left).toBeGreaterThanOrEqual(0);
				expect(now.panel!.right).toBeLessThanOrEqual(now.screen.width);
				expect(now.panel!.top, 'the panel begins below the pane\'s head').toBeGreaterThanOrEqual(now.terminal.top);
				expect(now.panel!.bottom).toBeLessThanOrEqual(now.row.top);
				for (const side of [now.field!.height, now.close!.height, now.close!.width]) expect(side).toBeGreaterThanOrEqual(43.5);
				const type = await page.locator('[data-pdmux-paste-field]').evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
				expect(type, 'an iPhone zooms the page for a field under 16px').toBeGreaterThanOrEqual(16);
			}
		});
	}

	test.describe('where the browser lets a page read', () => {
		test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

		test('[TC-PDTERM-288] the browser is asked once, while the lifted finger counts as the person acting', async ({ page }) => {
			await open(page);
			await copy(page, 'one\ntwo\r\n\tthree');
			await turn(page);
			await press(page, { rested: true });
			await expect.poll(() => wire(page)).toEqual([bracketed('one\rtwo\r\tthree')]);
			expect(await asked(page)).toEqual([{ active: true, focused: true }]);
			expect(await page.evaluate(() => document.activeElement === document.body), 'no keyboard was up and none came').toBe(true);
			await expect(note(page)).toHaveCount(0);
			await expect(panel(page)).toHaveCount(0);
		});

		test('[TC-PDTERM-288] a finger or a mouse that leaves the key before it is lifted pastes nothing', async ({ page }) => {
			await open(page);
			await copy(page, 'not this');
			await turn(page);
			const at = await centre(page, '[data-pdmux-key="paste"]');
			await press(page, { lift: { x: at.x + 120, y: at.y } });
			await press(page, { lift: { x: at.x, y: at.y - 140 } });
			const mouse = async (to: { x: number; y: number }): Promise<void> => {
				await page.mouse.move(at.x, at.y);
				await page.mouse.down();
				await page.mouse.move(to.x, to.y, { steps: 4 });
				await page.mouse.up();
			};
			await mouse({ x: at.x + 120, y: at.y });
			await mouse({ x: at.x, y: at.y - 140 });
			expect(await asked(page)).toEqual([]);
			expect(await wire(page)).toEqual([]);
			await press(page);
			await expect.poll(() => wire(page)).toEqual([bracketed('not this')]);
			await mouse({ x: at.x + 4, y: at.y + 4 });
			await expect.poll(() => wire(page)).toEqual([bracketed('not this'), bracketed('not this')]);
		});

		test('[TC-PDTERM-288] a character that is still being written goes first, and the keyboard stays up', async ({ page }) => {
			await open(page);
			await copy(page, 'pasted');
			await page.locator('.xterm-screen').tap({ position: { x: 60, y: 60 } });
			await page.evaluate((rows) => (window as unknown as Seen).paste.play(rows), recordings.basic.slice(0, 14));
			const held = await page.locator('.pdmux-unsent').textContent();
			expect(held).toHaveLength(1);
			expect(await wire(page)).toEqual([]);
			await turn(page);
			const typing = (): Promise<boolean> => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false);
			expect(await typing()).toBe(true);
			await press(page);
			await expect.poll(() => wire(page)).toEqual([`one:${held}`, bracketed('pasted')]);
			expect(await typing()).toBe(true);
		});

		test('[TC-PDTERM-288] what is on the clipboard cannot end the paste and go on as typing', async ({ page }) => {
			await open(page);
			await copy(page, 'safe\u001b[201~\rrm -rf x\r\u0003\u009b201~');
			await turn(page);
			await press(page);
			await expect.poll(() => wire(page)).toEqual([bracketed('safe\rrm -rf x\r201~')]);
		});

		test('[TC-PDTERM-290] an empty clipboard and a picture send nothing and say so', async ({ page }) => {
			for (const [size, query, name] of [
				[SCREENS[0], '', '320-en'],
				[SCREENS[0], 'lang=ko', '320-ko'],
				[SCREENS[2], '', '390-en'],
				[SCREENS[2], 'lang=ko&dark', '390-ko-dark'],
			] as const) {
				await open(page, { size, query });
				await page.evaluate(async () => {
					const canvas = new OffscreenCanvas(8, 8);
					canvas.getContext('2d')!.fillRect(0, 0, 8, 8);
					await navigator.clipboard.write([new ClipboardItem({ 'image/png': await canvas.convertToBlob() })]);
				});
				await turn(page);
				const before = await boxes(page);
				await press(page);
				await expect(note(page)).toHaveAttribute('data-pdmux-paste-note', 'empty');
				const now = await boxes(page);
				expect(now.note!.left).toBeGreaterThanOrEqual(0);
				expect(now.note!.right).toBeLessThanOrEqual(now.screen.width);
				expect(now.note!.bottom).toBeLessThanOrEqual(now.row.top);
				expect(now.note!.clipped).toBe(false);
				expect(now.terminal.height, 'the line takes no room from the terminal').toBe(before.terminal.height);
				await shot(page, `note-${name}`);
				expect(await wire(page)).toEqual([]);
				await expect(panel(page)).toHaveCount(0);
			}
		});
	});

	test('[TC-PDTERM-289] a browser that refuses opens the panel, and the phone\'s own Paste works in it', async ({ page }) => {
		await open(page);
		await setting(page, 'granted', 'clipboard-write');
		await copy(page, 'one\ntwo\u001b[201~');
		await setting(page, 'denied');
		await turn(page);
		await press(page);
		const field = page.locator('[data-pdmux-paste-field]');
		await expect(field).toBeFocused();
		await expect(field).toHaveAccessibleName(english.pdmux.paste.title);

		for (const close of [() => page.keyboard.press('Escape'), () => page.locator('[data-pdmux-paste-close]').tap()]) {
			await close();
			await expect(panel(page)).toHaveCount(0);
			expect(await wire(page)).toEqual([]);
			await press(page);
			await expect(field).toBeFocused();
		}
		// The browser's own paste into a field, which no permission is asked for.
		await page.keyboard.press('Control+V');
		await expect.poll(() => wire(page)).toEqual([bracketed('one\rtwo')]);
		await expect(panel(page)).toHaveCount(0);
	});

	test('[TC-PDTERM-289] a page opened over plain http has no clipboard to read and opens the panel', async ({ page, baseURL }) => {
		const base = 'http://phone.test';
		await page.route(`${base}/**`, async (route) => {
			const { pathname, search } = new URL(route.request().url());
			await route.fulfill({ response: await page.request.fetch(`${baseURL}${pathname}${search}`) });
		});
		await open(page, { base });
		expect(await page.evaluate(() => [isSecureContext, 'clipboard' in navigator])).toEqual([false, false]);
		await turn(page);
		await press(page);
		await expect(page.locator('[data-pdmux-paste-field]')).toBeFocused();
		expect(await wire(page)).toEqual([]);
	});

	test('pictures of the panel', async ({ page }) => {
		test.skip(!SHOT, 'set PDMUX_SHOTS to take them');
		for (const [size, query, name] of [
			[SCREENS[0], '', '320-en'],
			[SCREENS[0], 'lang=ko', '320-ko'],
			[SCREENS[2], '', '390-en'],
			[SCREENS[2], 'lang=ko', '390-ko'],
			[SCREENS[2], 'lang=ko&dark', '390-ko-dark'],
			[SCREENS[4], '', '834-en'],
		] as const) {
			await open(page, { size: { width: size.width, height: size.height - KEYBOARD }, query });
			if (query.includes('dark')) {
				await turn(page);
				await shot(page, 'keys-390-ko-dark');
			}
			await setting(page, 'denied');
			await turn(page);
			await press(page);
			await expect(panel(page)).toBeVisible();
			await shot(page, `panel-${name}`);
			await page.locator('[data-pdmux-paste-field]').pressSequentially('abc');
			await expect(page.locator('[data-pdmux-paste-insert]')).toBeVisible();
			if (query === 'lang=ko') await shot(page, `panel-typed-${name}`);
		}
	});
});
