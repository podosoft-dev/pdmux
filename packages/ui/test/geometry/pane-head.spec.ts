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
		if (!query.includes('tags=0')) await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-ready]').waitFor({ state: 'attached' });
	}

	/** What one head shows: measured, so the assertions below read real boxes. */
	async function probeHead(page: Page, id = 'p1') {
		return page.locator(`[data-pdmux-pane="${id}"] .pdmux-pane-head`).evaluate((element) => {
			const box = element.getBoundingClientRect();
			const inside = (node: Element) => {
				const rect = node.getBoundingClientRect();
				return rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5 && rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5;
			};
			// Everything drawn: the measuring row is off screen and hidden on purpose.
			const drawn = [...element.querySelectorAll('*')].filter((node) => !node.closest('[data-pdmux-measure]') && node.getClientRects().length > 0);
			const outside = drawn.filter((node) => !inside(node)).map((node) => `${node.getAttribute('class') ?? node.tagName} ${JSON.stringify(node.getBoundingClientRect().toJSON())}`);
			const caption = element.querySelector<HTMLElement>('.pdmux-pane-caption')!.getBoundingClientRect();
			const tags = element.querySelector<HTMLElement>('[data-pdmux-tags]');
			const tagsBox = tags?.getBoundingClientRect();
			const chips = [...element.querySelectorAll<HTMLElement>('[data-pdmux-tags-row] .pdmux-pane-tag:not(.pdmux-pane-tag-more)')];
			const more = element.querySelector<HTMLElement>('[data-pdmux-tags-more]');
			const name = element.querySelector<HTMLElement>('.pdmux-pane-name');
			const chip = element.querySelector<HTMLElement>('.pdmux-pane-activity');
			const word = element.querySelector<HTMLElement>('.pdmux-pane-activity-word');
			const meta = element.querySelector<HTMLElement>('.pdmux-pane-activity-meta');
			const shown = (node: HTMLElement | null) => (node ? node.getClientRects().length > 0 : false);
			return {
				height: box.height,
				outside,
				chips: chips.map((node) => {
					const rect = node.getBoundingClientRect();
					return {
						text: node.textContent,
						width: rect.width,
						height: rect.height,
						title: node.getAttribute('title'),
						// Whole, or ending in its own ellipsis at the 120px cap; never cut by the head or a neighbour.
						ownEllipsis: node.scrollWidth > node.clientWidth,
						pastBox: (tagsBox ? rect.right > tagsBox.right + 0.5 : false) || rect.right > caption.right + 0.5,
					};
				}),
				more: more ? more.textContent : null,
				moreInside: more && tagsBox ? more.getBoundingClientRect().right <= Math.min(tagsBox.right, caption.right) + 0.5 : true,
				nameWidth: name?.getBoundingClientRect().width ?? 0,
				originalShown: shown(element.querySelector<HTMLElement>('[data-pdmux-original]')),
				label: element.getAttribute('aria-label'),
				title: element.getAttribute('title'),
				moreLabel: more?.getAttribute('aria-label') ?? null,
				activity: chip
					? {
							form: chip.getAttribute('data-pdmux-activity-form'),
							wordShown: shown(word),
							metaShown: shown(meta),
							textShown: shown(chip.querySelector<HTMLElement>('.pdmux-pane-activity-text')),
							wordClipped: word ? word.scrollWidth > word.clientWidth : false,
							metaClipped: meta && shown(meta) ? meta.scrollWidth > meta.clientWidth : false,
						}
					: null,
			};
		});
	}

	for (const slab of [true, false]) {
		test(`[TC-PDUI-274] one line with six long tags and a 64-character name (${slab ? 'slab' : 'detached window'})`, async ({ page }) => {
			const numbers: string[] = [];
			for (const width of [280, 390, 420, 700, 1100]) {
				await open(page, `w=${width}&tags=6&name=64${slab ? '' : '&slab=0'}`, width);
				const probe = await probeHead(page);
				const where = `${slab ? 'slab' : 'detached'} pane ${width}px`;
				// The slab's head is 28px (`[TC-PDUI-264]`); the detached window's has no fixed height, and
				// one line of 18px chips and 3px padding is the shape it must keep (two lines were 40px+).
				if (slab) expect(probe.height, `${where}: head height`).toBe(28);
				else expect(probe.height, `${where}: head height`).toBeLessThanOrEqual(28);
				expect(probe.outside, `${where}: everything is inside the head`).toEqual([]);
				for (const chip of probe.chips) {
					expect(chip.pastBox, `${where}: chip ${chip.text} runs past its box`).toBe(false);
					expect(chip.height, `${where}: chip height`).toBe(18);
					expect(chip.width, `${where}: chip ${chip.text} is within its 120px cap`).toBeLessThanOrEqual(120.5);
					// A cut is only ever the chip's own ellipsis at the cap, and the full tag is its tooltip.
					if (chip.ownEllipsis) {
						expect(chip.width, `${where}: chip ${chip.text} is cut but not at its cap`).toBeGreaterThanOrEqual(119.5);
						expect(chip.title).toBe(chip.text);
					}
				}
				expect(probe.nameWidth, `${where}: the name keeps its floor`).toBeGreaterThanOrEqual(64);
				const hidden = 6 - probe.chips.length;
				if (probe.more !== null) expect(probe.more, `${where}: "+N" counts the hidden tags`).toBe(`+${hidden}`);
				if (hidden > 0) expect(probe.originalShown, `${where}: the session's own name is gone while a tag is folded`).toBe(false);
				expect(probe.moreInside, `${where}: "+N" inside its box`).toBe(true);
				// The full list is in the head's accessible name and tooltip.
				for (const tag of ['production-eu-west-1', 'needs-review-before-friday', 'deploy-api-gateway']) {
					expect(probe.label, `${where}: accessible name lists ${tag}`).toContain(tag);
					expect(probe.title, `${where}: tooltip lists ${tag}`).toContain(tag);
				}
				if (probe.more) expect(probe.moreLabel).toContain('needs-review-before-friday');
				// The state chip is one of three whole forms: word and details, the word, the icon.
				const activity = probe.activity!;
				expect(['full', 'word', 'icon'], `${where}: chip form`).toContain(activity.form);
				if (activity.form === 'full') expect([activity.wordShown, activity.metaShown], `${where}: full chip`).toEqual([true, true]);
				if (activity.form === 'word') expect([activity.wordShown, activity.metaShown], `${where}: word-only chip`).toEqual([true, false]);
				if (activity.form === 'icon') expect(activity.textShown, `${where}: icon-only chip`).toBe(false);
				expect(activity.wordClipped || activity.metaClipped, `${where}: the chip's text is not cut mid-word`).toBe(false);
				numbers.push(`${where}: form=${activity.form} tags=${probe.chips.length}${probe.more ? ` ${probe.more}` : ''} name=${Math.round(probe.nameWidth)}px original=${probe.originalShown}`);
			}
			console.log(numbers.join('\n'));
		});

		test(`[TC-PDUI-277] tags win over the muted name and the host: a 40-character name keeps tags at 700 and 420 (${slab ? 'slab' : 'detached window'})`, async ({ page }) => {
			// The pane is NOT the focused one: a focused head also draws its four buttons (134px), which is
			// the busiest a line gets and is measured by the test above. A detached window always draws them.
			const cases = slab ? ([[700, 2], [420, 1]] as const) : ([[1100, 2], [700, 1]] as const);
			for (const [width, atLeast] of cases) {
				await open(page, `w=${width}&tags=6&name=40&focus=p3${slab ? '' : '&slab=0'}`, width);
				const probe = await probeHead(page);
				const where = `${slab ? 'slab' : 'detached'} pane ${width}px`;
				expect(probe.chips.length, `${where}: whole tag chips shown`).toBeGreaterThanOrEqual(atLeast);
				expect(probe.nameWidth, `${where}: the name is never under its floor`).toBeGreaterThanOrEqual(64);
				if (probe.chips.length < 6) expect(probe.originalShown, `${where}: the session's own name is absent while a tag is folded`).toBe(false);
				expect(probe.outside, `${where}: everything is inside the head`).toEqual([]);
			}
		});
	}

	test('[TC-PDUI-274] a short name is not padded and a display name leads, then the session, then the host', async ({ page }) => {
		await open(page, 'w=700&tags=6&name=64', 700);
		const order = await page.locator('[data-pdmux-pane="p4"] .pdmux-pane-label').evaluate((label) =>
			[...label.children].map((node) => {
				const names = node.getAttribute('class') ?? '';
				return names.includes('pdmux-pane-number') ? 'number' : node.classList.contains('pdmux-pane-title-icon') ? 'icon' : names.replace('pdmux-pane-', '').split(' ')[0];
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

	test('[TC-PDUI-279] hovering an unfocused pane leaves its head background unchanged: focus is the only step in the bar', async ({ page }) => {
		for (const theme of THEMES) {
			await open(page, `w=700&theme=${theme}`, 700);
			const fills = () =>
				page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>('[data-pdmux-pane]')].map((pane) => [pane.getAttribute('data-pdmux-pane')!, getComputedStyle(pane.querySelector('.pdmux-pane-head')!).backgroundColor])));
			await page.mouse.move(2, 2);
			const parked = await fills();
			// p1 is focused, p2 asks for attention, p3 and p4 are plain: the focused fill belongs to p1 alone.
			expect(parked.p1, `${theme}: focused fill differs from an unfocused one`).not.toBe(parked.p3);
			expect(parked.p3, `${theme}: two unfocused heads share a fill`).toBe(parked.p4);
			for (const id of ['p3', 'p4', 'p2']) {
				await page.locator(`[data-pdmux-pane="${id}"] .pdmux-pane-head`).hover();
				await page.waitForTimeout(350);
				expect((await fills())[id], `${theme}: hovering ${id} changed its head fill`).toBe(parked[id]);
			}
		}
	});

	test('[TC-PDUI-275] every head is a visible bar, and its text reads, on every built-in terminal theme', async ({ page }, testInfo) => {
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
						if (node.closest('[data-pdmux-measure]') || node.getClientRects().length === 0) return false;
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

	/**
	 * A detached window draws the head on the page, not the terminal (no slab). Its focused, waiting and
	 * zoomed heads are tinted, and the page's muted colour is 4.5:1 on the page, not on the tint: the
	 * focused head, light, read 4.11:1 for its number and separator (2026-12-14). The tinted heads pull
	 * their quiet text a quarter of the way to the ink. The harness loads only the package's styles, so
	 * these are the package's fallback colours (Chromium, headless, dpr 1, Linux).
	 */
	test('[TC-PDUI-275] a detached window\'s head text reads at 4.5:1 too: unfocused, focused, waiting and zoomed, light and dark', async ({ page }) => {
		const lines: string[] = [];
		for (const look of ['light', 'dark'] as const) {
			await page.emulateMedia({ colorScheme: look });
			for (const zoom of [false, true]) {
				await open(page, 'w=700&tags=6&name=64&slab=0', 700);
				if (look === 'dark') await page.evaluate(() => document.documentElement.classList.add('dark'));
				if (zoom) {
					await page.locator('[data-pdmux-pane="p1"] [data-pdmux-zoom]').click();
					await expect(page.locator('[data-pdmux-pane="p1"]')).toHaveAttribute('data-pdmux-zoomed', 'true');
				}
				await page.waitForTimeout(150);
				const heads = zoom ? [['zoomed', 'p1']] : [['unfocused', 'p3'], ['focused', 'p1'], ['waiting', 'p2']];
				for (const [state, id] of heads) {
					const texts = await page.locator(`[data-pdmux-pane="${id}"] .pdmux-pane-head`).evaluate((head) => {
						const canvas = document.createElement('canvas');
						canvas.width = canvas.height = 1;
						const context = canvas.getContext('2d', { willReadFrequently: true })!;
						// ⚠ The canvas does not take `color(srgb …)` (a mixed colour's computed value): read that by hand.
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
						// What a leaf sits on: the first box up from it that paints (an unfocused head is transparent).
						const ground = (node: Element): number[] => {
							for (let at: Element | null = node; at; at = at.parentElement) {
								const colour = rgba(getComputedStyle(at).backgroundColor);
								if (colour[3]! > 250) return colour.slice(0, 3);
							}
							return [255, 255, 255];
						};
						const linear = (value: number) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
						const luminance = (color: number[]) => 0.2126 * linear(color[0]!) + 0.7152 * linear(color[1]!) + 0.0722 * linear(color[2]!);
						const ratio = (a: number[], b: number[]) => {
							const x = luminance(a);
							const y = luminance(b);
							return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
						};
						// Every leaf that carries text: a tag chip on its own colour, the rest on what is under them.
						const leaves = [...head.querySelectorAll<HTMLElement>('*')].filter((node) => {
							if (node.closest('[data-pdmux-measure]') || node.getClientRects().length === 0 || node instanceof SVGElement) return false;
							return [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() !== '');
						});
						return leaves.map((node) => ({ text: (node.textContent ?? '').trim().slice(0, 24), ratio: ratio(rgba(getComputedStyle(node).color).slice(0, 3), ground(node)) }));
					});
					expect(texts.length, `${look} ${state}: something to read`).toBeGreaterThan(2);
					const weakest = texts.reduce((low, item) => (item.ratio < low.ratio ? item : low));
					lines.push(`${look} ${state}: weakest "${weakest.text}" ${weakest.ratio.toFixed(2)}`);
					for (const item of texts) expect(item.ratio, `${look} ${state} detached head: "${item.text}" reads below 4.5:1`).toBeGreaterThanOrEqual(4.5);
				}
			}
		}
		console.log(lines.join('\n'));
	});

	/**
	 * "+N" is not the part that goes (2026-12-13, capture of a 600px tablet on touch). The pane's 44px
	 * buttons left the caption about 116px; the name kept its 64px floor beside the kind icon and the
	 * number, and the tags vanished with no "+N", while a mouse at the same size showed "+3". Now the
	 * host, then the kind icon, then the number give way so the name at its floor and "+N" stay
	 * (`fitPaneHead`, `spare`). The harness head has five buttons, so these pane widths give the
	 * tablet's caption.
	 */
	for (const [pointer, widths] of [['mouse', [285, 300]], ['touch', [400, 420]]] as const) {
		test.describe(`${pointer}`, () => {
			test.use({ hasTouch: pointer === 'touch' });
			test(`[TC-PDUI-282] a short head keeps the name at its floor and "+N", and the marks go first (${pointer})`, async ({ page }) => {
				for (const width of widths) {
					await open(page, `w=${width}&tags=3&name=46`, width);
					const probe = await probeHead(page);
					expect(probe.chips.length + (probe.more ? 1 : 0), `p1 at ${width}px (${pointer}): the head lost its tags: no chip and no "+N"`).toBeGreaterThanOrEqual(1);
					expect(probe.nameWidth, `p1 at ${width}px (${pointer}): the name is under its 64px floor`).toBeGreaterThanOrEqual(63.5);
					expect(probe.moreInside, `p1 at ${width}px (${pointer}): "+N" is cut`).toBe(true);
					expect(probe.outside, `p1 at ${width}px (${pointer}): drawn outside the head`).toEqual([]);
				}
				// With room the marks stay.
				await open(page, 'w=700&tags=3&name=46', 700);
				expect(await page.locator('[data-pdmux-pane="p1"] .pdmux-pane-label').getAttribute('data-pdmux-spared')).toBeNull();
				await expect(page.locator('[data-pdmux-pane="p1"] .pdmux-pane-label > .pdmux-pane-number')).toBeVisible();
			});
		});
	}
});
