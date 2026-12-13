import { expect, test, type Page } from '@playwright/test';

/**
 * The pane's title bar (2026-12-13, production 2x2 grid): every head is a bar of its own, and with
 * a display name and tags the head is still ONE line, with the tags giving way. Both are measured
 * here on the real stylesheet in a real engine.
 *
 * Measured with Playwright's bundled Chromium (headless, dpr 1, Linux).
 */
test.describe('pane head', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const THEMES = ['pdmux', 'dracula', 'light'] as const;

	async function open(page: Page, query: string, width: number): Promise<void> {
		// The viewport is wider than the grid (2w + 1): the grid stacks below 900px of VIEWPORT.
		await page.setViewportSize({ width: Math.max(1440, width * 2 + 40), height: 700 });
		await page.goto(`/?screen=panehead&${query}`);
		await page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head').waitFor();
		// The tags are drawn once they have been measured.
		if (!query.includes('tags=0')) await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-ready]').waitFor();
	}

	for (const slab of [true, false]) {
		test(`[TC-NEW-A1] one 28px line with six long tags and a 64-character name (${slab ? 'slab' : 'detached window'})`, async ({ page }) => {
			for (const width of [280, 390, 420, 700, 1100]) {
				await open(page, `w=${width}&tags=6&name=64${slab ? '' : '&slab=0'}`, width);
				const head = page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head');
				const probe = await head.evaluate((element) => {
					const box = element.getBoundingClientRect();
					const inside = (node: Element) => {
						const rect = node.getBoundingClientRect();
						return rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5 && rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5;
					};
					// Everything drawn: the measuring row is off screen and hidden on purpose.
					const drawn = [...element.querySelectorAll('*')].filter((node) => !node.closest('[data-pdmux-tags-measure]') && node.getClientRects().length > 0);
					const outside = drawn.filter((node) => !inside(node)).map((node) => `${node.className || node.tagName} ${JSON.stringify(node.getBoundingClientRect().toJSON())}`);
					const caption = element.querySelector<HTMLElement>('.pdmux-pane-caption')!.getBoundingClientRect();
					const tags = element.querySelector<HTMLElement>('[data-pdmux-tags]');
					const tagsBox = tags?.getBoundingClientRect();
					const chips = [...element.querySelectorAll<HTMLElement>('.pdmux-pane-tag:not(.pdmux-pane-tag-more)')].filter((chip) => !chip.closest('[data-pdmux-tags-measure]'));
					const more = element.querySelector<HTMLElement>('[data-pdmux-tags-more]');
					const name = element.querySelector<HTMLElement>('.pdmux-pane-name');
					return {
						height: box.height,
						outside,
						chips: chips.map((chip) => ({ text: chip.textContent, clipped: chip.scrollWidth > chip.clientWidth, height: chip.getBoundingClientRect().height, pastBox: tagsBox ? chip.getBoundingClientRect().right > tagsBox.right + 0.5 || chip.getBoundingClientRect().right > caption.right + 0.5 : false })),
						more: more ? more.textContent : null,
						moreInside: more && tagsBox ? more.getBoundingClientRect().right <= Math.min(tagsBox.right, caption.right) + 0.5 : true,
						nameWidth: name?.getBoundingClientRect().width ?? 0,
						label: element.getAttribute('aria-label'),
						title: element.getAttribute('title'),
						moreLabel: more?.getAttribute('aria-label') ?? null,
					};
				});
				const where = `${slab ? 'slab' : 'detached'} pane ${width}px`;
				// The slab's head is 28px (`[TC-PDUI-264]`); the detached window's has no fixed height, and
				// one line of 18px chips and 3px padding is the shape it must keep (two lines were 40px+).
				if (slab) expect(probe.height, `${where}: head height`).toBe(28);
				else expect(probe.height, `${where}: head height`).toBeLessThanOrEqual(28);
				expect(probe.outside, `${where}: everything is inside the head`).toEqual([]);
				for (const chip of probe.chips) {
					expect(chip.clipped, `${where}: chip ${chip.text} is cut`).toBe(false);
					expect(chip.pastBox, `${where}: chip ${chip.text} runs past its box`).toBe(false);
					expect(chip.height, `${where}: chip height`).toBe(18);
				}
				expect(probe.nameWidth, `${where}: the name keeps its floor`).toBeGreaterThanOrEqual(64);
				const hidden = 6 - probe.chips.length;
				if (probe.more !== null) expect(probe.more, `${where}: "+N" counts the hidden tags`).toBe(`+${hidden}`);
				else expect(hidden, `${where}: tags are hidden without a "+N"`).toBeLessThanOrEqual(6 - probe.chips.length === 0 ? 6 : 0);
				expect(probe.moreInside, `${where}: "+N" inside its box`).toBe(true);
				// The full list is in the head's accessible name and tooltip.
				for (const tag of ['production-eu-west-1', 'needs-review-before-friday']) {
					expect(probe.label, `${where}: accessible name lists ${tag}`).toContain(tag);
					expect(probe.title, `${where}: tooltip lists ${tag}`).toContain(tag);
				}
				if (probe.more) expect(probe.moreLabel).toContain('needs-review-before-friday');
			}
			// A long name leaves the tags only what is left; a shorter one leaves room for several.
			await open(page, `w=1100&tags=6&name=24${slab ? '' : '&slab=0'}`, 1100);
			const shown = await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-row] .pdmux-pane-tag:not(.pdmux-pane-tag-more)').count();
			expect(shown, `${slab ? 'slab' : 'detached'}: tags that fit at 1100px with a 24-character name`).toBeGreaterThanOrEqual(2);
		});
	}

	test('[TC-NEW-A1] a short name is not padded and a display name leads, then the session, then the host', async ({ page }) => {
		await open(page, 'w=700&tags=6&name=64', 700);
		const order = await page.locator('[data-pdmux-pane="p4"] .pdmux-pane-label').evaluate((label) =>
			[...label.children].map((node) => {
				const names = node.getAttribute('class') ?? '';
				return names.includes('pdmux-pane-number') ? 'number' : node.tagName === 'svg' ? 'icon' : names.replace('pdmux-pane-', '').split(' ')[0];
			}),
		);
		expect(order).toEqual(['number', 'icon', 'alias', 'target', 'host']);
		const plain = await page.locator('[data-pdmux-pane="p3"] .pdmux-pane-label').evaluate((label) => {
			const name = label.querySelector<HTMLElement>('.pdmux-pane-name');
			return { children: [...label.children].map((node) => node.getAttribute('class') ?? ''), nameWidth: name?.getBoundingClientRect().width ?? 0 };
		});
		expect(plain.children.some((name) => name.includes('pdmux-pane-original')), 'no display name, no second name').toBe(false);
		expect(plain.nameWidth, 'a short name is its own width, not the 64px floor').toBeLessThan(50);
	});

	test('[TC-NEW-A2] every head is a visible bar, and its text reads, on every built-in terminal theme', async ({ page }, testInfo) => {
		for (const theme of THEMES) {
			await open(page, `w=700&theme=${theme}&tags=6&name=64`, 700);
			await page.locator('[data-harness="panehead"]').screenshot({ path: testInfo.outputPath(`${theme}-2x2.png`) });
			const probe = await page.evaluate(() => {
				const canvas = document.createElement('canvas');
				canvas.width = canvas.height = 1;
				const context = canvas.getContext('2d', { willReadFrequently: true })!;
				// Any CSS colour the engine computes (colour-mix comes back as `color(srgb …)`) to sRGB bytes.
				const rgb = (css: string): [number, number, number] => {
					context.clearRect(0, 0, 1, 1);
					context.fillStyle = '#000';
					context.fillStyle = css;
					context.fillRect(0, 0, 1, 1);
					const data = context.getImageData(0, 0, 1, 1).data;
					return [data[0]!, data[1]!, data[2]!];
				};
				const linear = (value: number) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
				const luminance = (color: number[]) => 0.2126 * linear(color[0]!) + 0.7152 * linear(color[1]!) + 0.0722 * linear(color[2]!);
				const ratio = (a: number[], b: number[]) => {
					const x = luminance(a);
					const y = luminance(b);
					return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
				};
				const oklab = (color: number[]) => {
					const [r, g, b] = color.map((value) => linear(value)) as [number, number, number];
					const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
					const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
					const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
					return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
				};
				const distance = (a: number[], b: number[]) => {
					const x = oklab(a);
					const y = oklab(b);
					return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!);
				};
				const pane = (id: string) => document.querySelector<HTMLElement>(`[data-pdmux-pane="${id}"]`)!;
				const terminal = rgb(getComputedStyle(pane('p3')).backgroundColor);
				const states: Record<string, { fill: number[]; text: { text: string; ratio: number }[] }> = {};
				for (const [state, id] of [['unfocused', 'p3'], ['focused', 'p1'], ['attention', 'p2']] as const) {
					const head = pane(id).querySelector<HTMLElement>('.pdmux-pane-head')!;
					const fill = rgb(getComputedStyle(head).backgroundColor);
					// Every leaf that carries text or is a control: its colour on the head. A tag chip sits on
					// its own colour, so it is measured against that; "+N" is an outline on the head.
					const leaves = [...head.querySelectorAll<HTMLElement>('*')].filter((node) => {
						if (node.closest('[data-pdmux-tags-measure]') || node.getClientRects().length === 0) return false;
						if (node instanceof SVGElement) return false;
						return [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() !== '') || node.matches('button');
					});
					const text = leaves.map((node) => {
						const own = node.classList.contains('pdmux-pane-tag') && !node.classList.contains('pdmux-pane-tag-more') ? rgb(getComputedStyle(node).backgroundColor) : fill;
						return { text: (node.textContent ?? node.className).trim().slice(0, 24), ratio: ratio(rgb(getComputedStyle(node).color), own) };
					});
					states[state] = { fill, text };
				}
				const u = states.unfocused!.fill;
				const f = states.focused!.fill;
				const a = states.attention!.fill;
				return {
					headOnTerminal: { unfocused: ratio(u, terminal), focused: ratio(f, terminal), attention: ratio(a, terminal) },
					focusedOnUnfocused: ratio(f, u),
					// A waiting head differs by hue as much as by lightness: its distance in OKLab.
					attentionDistance: { unfocused: distance(a, u), focused: distance(a, f) },
					attentionRatio: { unfocused: ratio(a, u), focused: ratio(a, f) },
					text: Object.fromEntries(Object.entries(states).map(([state, value]) => [state, value.text])),
				};
			});
			console.log(`${theme}: ${JSON.stringify({ ...probe, text: undefined })}`);
			expect(probe.headOnTerminal.unfocused, `${theme}: unfocused head on the terminal`).toBeGreaterThanOrEqual(1.3);
			expect(probe.headOnTerminal.attention, `${theme}: waiting head on the terminal`).toBeGreaterThanOrEqual(1.3);
			expect(probe.focusedOnUnfocused, `${theme}: focused head on an unfocused head`).toBeGreaterThanOrEqual(1.25);
			expect(probe.attentionDistance.unfocused, `${theme}: a waiting head differs from an unfocused one`).toBeGreaterThanOrEqual(0.04);
			expect(probe.attentionDistance.focused, `${theme}: a waiting head differs from the focused one`).toBeGreaterThanOrEqual(0.04);
			for (const [state, texts] of Object.entries(probe.text)) {
				expect(texts.length, `${theme} ${state}: something to read`).toBeGreaterThan(2);
				for (const item of texts) expect(item.ratio, `${theme} ${state} head: "${item.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
			}
		}
	});
});
