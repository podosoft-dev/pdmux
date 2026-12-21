import { expect, test, type Page } from '@playwright/test';

/**
 * One size per terminal session (2026-12-14). The same session can be open on a desktop and a
 * phone at once, and a terminal has one size: the screen that last typed or pressed "fit to this
 * screen" owns it. A pane that shows its session at another screen's size says so in its head and
 * offers to take the size; a phone's keyboard opening and closing never resizes it.
 *
 * The host's answer is played by the harness (`?size=`); every `resize` and `take` the panes send is
 * on `window.__pdmuxSent`. Measured with Playwright's bundled Chromium (headless, dpr 1, Linux).
 */
test.describe('size owner', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	/** Screenshots for a person to look at; the scratch folder when the run names one. */
	const shot = (name: string, fallback: string): string => (process.env.PDMUX_SHOTS ? `${process.env.PDMUX_SHOTS}/${name}` : fallback);

	type Sent = Array<{ type: 'resize' | 'take'; slotId: string; cols?: number; rows?: number }>;
	const sent = (page: Page): Promise<Sent> => page.evaluate(() => (globalThis as unknown as { __pdmuxSent: Sent }).__pdmuxSent.slice());

	async function openHead(page: Page, query: string, width: number): Promise<void> {
		// Wider than the grid (2w + 1): the grid stacks below 900px of viewport.
		await page.setViewportSize({ width: Math.max(1440, width * 2 + 40), height: 700 });
		await page.goto(`/?screen=panehead&${query}`);
		await page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head').waitFor();
		await page.locator('[data-pdmux-pane="p1"] .xterm').waitFor();
		if (!query.includes('tags=0')) await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-ready]').waitFor({ state: 'attached' });
	}

	async function watchResizeErrors(page: Page): Promise<void> {
		await page.addInitScript(() => {
			window.addEventListener('error', (event) => {
				if (event.message.startsWith('ResizeObserver loop')) {
					document.documentElement.dataset.resizeError = event.message;
				}
			});
		});
	}

	async function expectResizeDelivered(page: Page, where: string): Promise<void> {
		// Let the surface's first observation and the following layout both finish.
		const error = await page.evaluate(async () => {
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			return document.documentElement.dataset.resizeError;
		});
		expect.soft(error, where).toBeUndefined();
	}

	test('[TC-PDUI-289] the control shows only while another screen sets a different size, and pressing it takes the size', async ({ page }) => {
		for (const size of ['unknown', 'owner', 'same'] as const) {
			await openHead(page, `w=700&tags=6&name=64&size=${size}`, 700);
			// Give the pane its first answers (open, the fit, the size) before saying nothing came.
			await page.waitForTimeout(300);
			await expect(page.locator('[data-pdmux-pane="p1"] [data-pdmux-size-take]'), `size=${size}: no control`).toHaveCount(0);
		}
		await openHead(page, 'w=700&tags=6&name=64&size=other', 700);
		const control = page.locator('[data-pdmux-pane="p1"] [data-pdmux-size-take]');
		await expect(control).toBeVisible();
		await expect(control).toHaveAttribute('aria-label', /Fit to this screen/);
		await expect(control).toHaveAttribute('aria-label', /180×48/);
		await expect(control).toHaveAttribute('title', /180×48/);
		const before = (await sent(page)).filter((frame) => frame.type === 'take');
		expect(before, 'nothing takes the size before the press').toEqual([]);
		await control.click();
		expect((await sent(page)).filter((frame) => frame.type === 'take'), 'the press takes the size for its own pane').toEqual([{ type: 'take', slotId: 'p1' }]);
	});

	/** The head with the control: measured, so the assertions read real boxes. */
	async function probe(page: Page) {
		return page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head').evaluate((element) => {
			const box = element.getBoundingClientRect();
			const heading = element.querySelector<HTMLElement>('.pdmux-pane-heading')!;
			const room = heading.getBoundingClientRect();
			// Inside the heading, not only the head: the heading clips, so an item pushed past it is not seen.
			const clipped = (node: Element, edge: DOMRect) => {
				const rect = node.getBoundingClientRect();
				return rect.width > 0 && (rect.top < edge.top - 0.5 || rect.bottom > edge.bottom + 0.5 || rect.left < edge.left - 0.5 || rect.right > edge.right + 0.5);
			};
			const drawn = (root: Element) => [...root.querySelectorAll('*')].filter((node) => !node.closest('[data-pdmux-measure]') && node.getClientRects().length > 0);
			// Absent on the head without an offer (`without`): measured against the host's text instead.
			const control = element.querySelector<HTMLElement>('[data-pdmux-size-take]') ?? element.querySelector<HTMLElement>('.pdmux-pane-host')!;
			const text = control.querySelector<HTMLElement>('.pdmux-pane-size-text') ?? control;
			const name = element.querySelector<HTMLElement>('.pdmux-pane-name');
			const chips = element.querySelectorAll('[data-pdmux-tags-row] .pdmux-pane-tag:not(.pdmux-pane-tag-more)').length;
			const more = element.querySelector<HTMLElement>('[data-pdmux-tags-more]');
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = 1;
			const context = canvas.getContext('2d', { willReadFrequently: true })!;
			// ⚠ The canvas does not take `color(srgb …)` (a mixed head's computed fill): read that by hand.
			const rgba = (css: string): number[] => {
				const srgb = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/.exec(css);
				if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, (srgb[4] === undefined ? 1 : Number(srgb[4])) * 255];
				context.clearRect(0, 0, 1, 1);
				context.fillStyle = 'rgba(1, 2, 3, 0.5)';
				context.fillStyle = css;
				if (context.fillStyle === 'rgba(1, 2, 3, 0.5)') throw new Error(`unread colour ${css}`);
				context.fillRect(0, 0, 1, 1);
				return [...context.getImageData(0, 0, 1, 1).data];
			};
			// The colour the control sits on: the first ancestor that paints one (a detached head is transparent).
			let surface: Element | null = control;
			let ground = [255, 255, 255];
			while (surface) {
				const colour = rgba(getComputedStyle(surface).backgroundColor);
				if (colour[3]! > 250) {
					ground = colour.slice(0, 3);
					break;
				}
				surface = surface.parentElement;
			}
			const linear = (value: number) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
			const luminance = (color: number[]) => 0.2126 * linear(color[0]!) + 0.7152 * linear(color[1]!) + 0.0722 * linear(color[2]!);
			const b = luminance(ground);
			const contrast = (node: Element) => {
				const a = luminance(rgba(getComputedStyle(node).color));
				return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
			};
			const controlBox = control.getBoundingClientRect();
			return {
				height: box.height,
				gap: Number.parseFloat(getComputedStyle(heading).columnGap) || 0,
				clipped: [...drawn(element).filter((node) => clipped(node, box)), ...drawn(heading).filter((node) => clipped(node, room))].map((node) => node.getAttribute('class') ?? node.tagName),
				control: {
					form: control.getAttribute('data-pdmux-size-form'),
					width: controlBox.width,
					height: controlBox.height,
					textShown: text.getClientRects().length > 0,
					textCut: text.getClientRects().length > 0 && text.scrollWidth > text.clientWidth + 0.5,
					label: control.getAttribute('aria-label') ?? '',
					ratio: contrast(control),
				},
				// The head's own quiet text (the number of a detached head, the host of a slab), on the same
				// ground: the control is never weaker.
				hostRatio: contrast(element.querySelector('.pdmux-pane-index') ?? element.querySelector('.pdmux-pane-host')!),
				// The app's menu (the harness draws the app's pill): whole in the head, and whether it holds the control.
				menu: (() => {
					const button = element.querySelector<HTMLElement>('[data-harness-menu]');
					if (!button) return null;
					const rect = button.getBoundingClientRect();
					const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
					return { width: rect.width, height: rect.height, reached: at !== null && button.contains(at), holds: button.getAttribute('data-harness-size-in-menu') };
				})(),
				nameWidth: name?.getBoundingClientRect().width ?? 0,
				nameWhole: name ? name.scrollWidth <= name.clientWidth + 0.5 : false,
				chips,
				more: more?.textContent ?? null,
			};
		});
	}

	/** The same head with no control (`size=unknown`): what the line keeps without it. */
	async function without(page: Page, query: string, width: number, dark: boolean) {
		await openHead(page, query.replace('size=other', 'size=unknown'), width);
		if (dark) await page.evaluate(() => document.documentElement.classList.add('dark'));
		await page.waitForTimeout(150);
		const head = await probe(page);
		return { tags: head.chips + (head.more ? 1 : 0), more: head.more, clipped: head.clipped, nameWidth: head.nameWidth };
	}

	/** Slab heads take the terminal theme's colours; a detached head takes the page's scheme. */
	const looks = [
		{ slab: true, look: 'light', query: '&theme=light' },
		{ slab: true, look: 'dark', query: '&theme=pdmux' },
		{ slab: false, look: 'light', query: '&slab=0' },
		{ slab: false, look: 'dark', query: '&slab=0' },
	] as const;

	for (const pointer of ['mouse', 'touch'] as const) {
		test.describe(pointer, () => {
			test.use({ hasTouch: pointer === 'touch' });
			test(`[TC-PDUI-344] the initial fit delivers every resize notification (${pointer})`, async ({ page }) => {
				await watchResizeErrors(page);
				for (const width of [320, 390, 700]) {
					await openHead(page, `w=${width}&tags=6&name=64&size=other&theme=light`, width);
					await page.locator('[data-pdmux-pane="p1"] [data-pdmux-size-take]').waitFor({ state: 'attached' });
					await expectResizeDelivered(page, `${width}px`);
				}
			});

			test(`[TC-PDUI-348] changing the height reports new rows without dropping a heading resize (${pointer})`, async ({ page }) => {
				await watchResizeErrors(page);
				for (const width of [320, 390, 700]) {
					await openHead(page, `w=${width}&tags=6&name=64&size=other&theme=light`, width);
					const control = page.locator('[data-pdmux-pane="p1"] [data-pdmux-size-take]');
					await expect(control).toHaveAttribute('aria-label', /180×48/);
					await expectResizeDelivered(page, `${width}px at rest`);
					const grid = page.locator('[data-harness="panehead"]');
					const rows: number[] = [];
					// Two rows of panes: a 32px grid change gives each surface 16px.
					for (const height of [392, 360, 392, 360]) {
						const before = (await sent(page)).length;
						await grid.evaluate((el, value) => { el.style.height = `${value}px`; }, height);
						await expectResizeDelivered(page, `${width}px at height ${height}`);
						const next = (await sent(page)).slice(before).find((frame) => frame.slotId === 'p1' && frame.type === 'resize')?.rows ?? 0;
						expect(next, 'the resize reached the adapter').toBeGreaterThan(0);
						rows.push(next);
					}
					expect(rows[0]).toBeGreaterThan(rows[1]!);
					expect(rows.slice(2)).toEqual(rows.slice(0, 2));
					await expect(control).toHaveAttribute('aria-label', /180×48/);
				}
			});

			test(`[TC-PDUI-290] the head keeps one line with the control, a 64-character name and six tags (${pointer})`, async ({ page }, testInfo) => {
				test.setTimeout(120_000);
				const numbers: string[] = [];
				for (const { slab, look, query: lookQuery } of looks) {
					await page.emulateMedia({ colorScheme: look });
					// 700 is a 2x2 pane in a 1440 window; 390 and 320 are a pane (or a detached window) at phone widths.
					for (const width of [700, 390, 320]) {
						const query = `w=${width}&tags=6&name=64&size=other${lookQuery}`;
						const base = await without(page, query, width, !slab && look === 'dark');
						await openHead(page, query, width);
						if (!slab && look === 'dark') await page.evaluate(() => document.documentElement.classList.add('dark'));
						await page.locator('[data-pdmux-pane="p1"] [data-pdmux-size-take]').waitFor({ state: 'attached' });
						await page.waitForTimeout(150);
						const where = `${pointer} ${slab ? 'slab' : 'detached'} ${look} ${width}px`;
						const head = await probe(page);
						if (pointer === 'touch') expect(head.height, `${where}: head height`).toBe(44);
						else if (slab) expect(head.height, `${where}: head height`).toBe(28);
						else expect(head.height, `${where}: head height`).toBeLessThanOrEqual(28);
						// Nothing cut that the same head without the control does not cut already (a detached window
						// 320px wide on touch cuts its name with or without it: 44px buttons leave the heading 73px).
						expect(head.clipped.filter((name) => !base.clipped.includes(name)), `${where}: an item is cut by the head or the heading`).toEqual([]);
						expect(['full', 'icon', 'none'], `${where}: control form`).toContain(head.control.form);
						expect(head.control.textShown, `${where}: words only in the full form`).toBe(head.control.form === 'full');
						expect(head.control.textCut, `${where}: the control's words are cut`).toBe(false);
						expect(head.control.label, `${where}: the control keeps its name`).toContain('Fit to this screen');
						// The name's floor outranks the control.
						if (!head.nameWhole) expect(head.nameWidth, `${where}: the name is under its floor beside the control`).toBeGreaterThanOrEqual(63.5);
						// "+N" outlives the control: the line keeps a tag or "+N" wherever it keeps one without it.
						const tags = head.chips + (head.more ? 1 : 0);
						if (base.tags > 0) expect(tags, `${where}: "+N" went before the control`).toBeGreaterThanOrEqual(1);
						if (head.control.form === 'full') expect(tags, `${where}: the control kept its words while the tags went`).toBeGreaterThanOrEqual(1);
						if (head.more) expect(head.more, `${where}: "+N" counts the hidden tags`).toBe(`+${6 - head.chips}`);
						// A pane at phone widths on touch, with the app's pill (output, zoom, menu): "+6" stays, and at
						// 320px the control is in the menu (at 390px its icon still fits beside the floor, the chip and "+6").
						if (pointer === 'touch' && width < 700) expect(head.more, `${where}: "+6" beside the name`).toBe('+6');
						if (pointer === 'touch' && width === 320) expect(head.control.form, `${where}: the control is in the menu`).toBe('none');
						// Off the line, the line is the line without it, and the pane's menu holds it, whole and pressable.
						if (head.control.form === 'none') {
							expect(head.more, `${where}: "+N" without the control`).toBe(base.more);
							expect(Math.abs(head.nameWidth - base.nameWidth), `${where}: the name without the control`).toBeLessThan(0.5);
							expect(head.menu?.holds, `${where}: the menu offers the control, with the other size`).toBe('180×48');
							expect(head.menu?.reached, `${where}: the menu button is not covered`).toBe(true);
							if (pointer === 'touch') expect(head.menu!.width, `${where}: the menu button on touch`).toBeGreaterThanOrEqual(43.5);
						} else {
							expect(head.menu?.holds ?? null, `${where}: the menu offers the control the head draws`).toBeNull();
						}
						if (head.control.form !== 'none') {
							if (pointer === 'touch') {
								expect(head.control.width, `${where}: control width on touch`).toBeGreaterThanOrEqual(43.5);
								expect(head.control.height, `${where}: control height on touch`).toBeGreaterThanOrEqual(43.5);
							}
							// 4.5:1 on every head: a tinted head pulls its quiet text toward the ink (`[TC-PDUI-275]`).
							expect(head.control.ratio, `${where}: the control reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
						}
						numbers.push(`${where}: control=${head.control.form} ${Math.round(head.control.width)}px name=${Math.round(head.nameWidth)}px tags=${head.chips}${head.more ? ` ${head.more}` : ''} (without: ${base.tags}${base.more ? ` ${base.more}` : ''}${base.clipped.length ? `, cut: ${base.clipped.join(' ')}` : ''}) ratio=${head.control.ratio.toFixed(2)} host=${head.hostRatio.toFixed(2)}`);
						const file = width === 700 && slab ? `grid-${pointer}-${look}-1440.png` : `head-${pointer}-${slab ? 'slab' : 'detached'}-${look}-${width}.png`;
						await page.locator(width === 700 && slab ? '[data-harness="panehead"]' : '[data-pdmux-pane="p1"] .pdmux-pane-head').screenshot({ path: shot(file, testInfo.outputPath(file)) });
					}
				}
				console.log(numbers.join('\n'));
			});
		});
	}

	/**
	 * A phone's keyboard covers half the screen whenever a person types, and the shell shrinks to
	 * what is left. Refitting to that box resized the session twice per sentence typed, for every
	 * screen showing it. The pane keeps its rows while the keyboard is open and shows the rows around
	 * the cursor.
	 */
	test.describe('keyboard', () => {
		test.use({ hasTouch: true });

		async function grid(page: Page) {
			return page.locator('[data-harness="keyboard"]').evaluate((root) => {
				const surface = root.querySelector<HTMLElement>('[data-pdmux-surface]')!;
				const box = surface.getBoundingClientRect();
				const rows = root.querySelectorAll('.xterm-rows > div').length;
				// The cursor sits after the last prompt the echo session printed (`$ `): that row is the cursor's.
				const prompt = [...root.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.textContent?.startsWith('$')).pop();
				const cursorBox = prompt?.getBoundingClientRect() ?? null;
				const keys = root.querySelector<HTMLElement>('[data-pdmux-keys]');
				const hit = (node: HTMLElement | null): boolean => {
					if (!node) return false;
					const rect = node.getBoundingClientRect();
					const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
					return at !== null && node.contains(at);
				};
				return {
					rows,
					held: surface.hasAttribute('data-pdmux-held'),
					transform: root.querySelector<HTMLElement>('.xterm')!.style.transform,
					box: { top: box.top, bottom: box.bottom },
					cursor: cursorBox ? { top: cursorBox.top, bottom: cursorBox.bottom } : null,
					promptInside: prompt ? prompt.getBoundingClientRect().top >= box.top - 0.5 && prompt.getBoundingClientRect().bottom <= box.bottom + 0.5 : false,
					// The terminal ends inside the screen that is left above the keyboard.
					surfaceInside: box.bottom <= root.getBoundingClientRect().bottom + 0.5,
					keysReached: hit(keys),
				};
			});
		}

		type Harness = { keyboard: { sent: Sent; set: (open: boolean, height: number, width?: number) => void } };
		const setKeyboard = (page: Page, open: boolean, height: number, width?: number) =>
			page.evaluate(([o, h, w]) => (globalThis as unknown as Harness).keyboard.set(o as boolean, h as number, w as number | undefined), [open, height, width] as const);
		const frames = (page: Page): Promise<Sent> => page.evaluate(() => (globalThis as unknown as Harness).keyboard.sent.slice());

		test('[TC-PDUI-345] a detached pane delivers header measurements through a keyboard rotation', async ({ page }) => {
			await watchResizeErrors(page);
			await page.setViewportSize({ width: 390, height: 844 });
			await page.goto('/keyboard.html?h=640&detached');
			await page.locator('[data-harness="keyboard"] .xterm-rows').waitFor();
			await expect.poll(async () => (await grid(page)).cursor !== null).toBe(true);
			await expectResizeDelivered(page, 'portrait');
			await setKeyboard(page, true, 300, 700);
			await expectResizeDelivered(page, 'landscape');
		});

		// A phone's shell pane (with its key row), and the app's detached `/terminal` window (one cell of a
		// grid, no key row), which feeds the same sensor to the grid.
		for (const where of ['shell', 'detached'] as const) {
		test(`[TC-PDUI-292] the keyboard opening keeps the rows, shows the cursor, and sends no resize (${where})`, async ({ page }, testInfo) => {
			const file = (name: string) => (where === 'shell' ? name : name.replace('keyboard-', 'keyboard-detached-'));
			await page.setViewportSize({ width: 390, height: 844 });
			await page.goto(`/keyboard.html?h=640${where === 'detached' ? '&detached' : ''}`);
			await page.locator('[data-harness="keyboard"] .xterm-rows').waitFor();
			await expect.poll(async () => (await grid(page)).cursor !== null).toBe(true);
			// The pane settles at its box first (the open, then the observer's fit).
			await page.waitForTimeout(400);
			const closed = await grid(page);
			const before = (await frames(page)).length;
			expect(closed.held).toBe(false);
			expect(closed.promptInside, 'the prompt is on screen before the keyboard').toBe(true);
			await page.locator('[data-harness="keyboard"]').screenshot({ path: shot(file('keyboard-closed.png'), testInfo.outputPath(file('keyboard-closed.png'))) });

			// The keyboard covers 290px: the shell (and the pane) shrink to what is left.
			await setKeyboard(page, true, 350);
			await page.waitForTimeout(400);
			const open = await grid(page);
			await page.locator('[data-harness="keyboard"]').screenshot({ path: shot(file('keyboard-open.png'), testInfo.outputPath(file('keyboard-open.png'))) });
			expect(open.rows, 'the keyboard opening keeps the rows').toBe(closed.rows);
			expect((await frames(page)).slice(before), 'the keyboard opening sends no resize').toEqual([]);
			expect(open.held, 'the grid is held taller than its box').toBe(true);
			expect(open.cursor, 'the cursor is drawn').not.toBeNull();
			expect(open.cursor!.top, 'the cursor row is inside the box (top)').toBeGreaterThanOrEqual(open.box.top - 0.5);
			expect(open.cursor!.bottom, 'the cursor row is inside the box (bottom)').toBeLessThanOrEqual(open.box.bottom + 0.5);
			expect(open.promptInside, 'the prompt row is on screen').toBe(true);
			expect(open.surfaceInside, 'the terminal ends above the keyboard').toBe(true);
			if (where === 'shell') expect(open.keysReached, 'the key row is not covered by the terminal').toBe(true);

			// Typing moves the cursor down a row: the crop follows it.
			await page.locator('[data-harness="keyboard"] .xterm-helper-textarea').focus();
			await page.keyboard.type('a');
			await page.keyboard.press('Enter');
			await page.waitForTimeout(200);
			const typed = await grid(page);
			expect(typed.cursor!.bottom, 'the crop follows the cursor').toBeLessThanOrEqual(typed.box.bottom + 0.5);

			// The keyboard closes: the same rows, the whole grid, still no resize.
			await setKeyboard(page, false, 640);
			await page.waitForTimeout(400);
			const again = await grid(page);
			expect(again.rows).toBe(closed.rows);
			expect(again.held, 'no crop once the keyboard is closed').toBe(false);
			expect(again.transform).toBe('');
			expect((await frames(page)).slice(before), 'the keyboard closing sends no resize').toEqual([]);

			// The browser's own chrome changing the height with no keyboard refits as before.
			await setKeyboard(page, false, 560);
			await page.waitForTimeout(400);
			const chrome = await grid(page);
			expect(chrome.rows, 'a shorter box without a keyboard has fewer rows').toBeLessThan(closed.rows);
			expect((await frames(page)).slice(before).filter((frame) => frame.type === 'resize').at(-1)?.rows, 'and says so').toBe(chrome.rows);

			// A rotation while the keyboard is open (the width changes) refits as before too.
			await setKeyboard(page, false, 640);
			await page.waitForTimeout(300);
			const portrait = await grid(page);
			await setKeyboard(page, true, 300, 700);
			await page.waitForTimeout(400);
			const rotated = await grid(page);
			expect(rotated.held, 'a new width is not held').toBe(false);
			expect(rotated.rows, 'a rotated box fits its own rows').toBeLessThan(portrait.rows);
		});
		}
	});
});
