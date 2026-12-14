import { expect, test, type Page } from '@playwright/test';

/**
 * A workflow run's chip and tags on a pane's head (`TerminalPane`'s `run`): the head stays ONE line
 * with the longest subject, four run tags and six of the person's own tags; the run's chips come
 * first, are drawn apart from a person's tags by an icon, and fold by the same rule (`fitPaneHead`)
 * with "+N" last. Measured on the real stylesheet in a real engine, and in the reconnecting state too.
 *
 * Measured with Playwright's bundled Chromium (headless, dpr 1, Linux).
 */
test.describe('pane head with a run', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const STATES = [
		['online', ''],
		['reconnecting', '&reconnecting=1'],
		['lost', '&lost=1'],
	] as const;

	async function open(page: Page, query: string, width: number): Promise<void> {
		await page.setViewportSize({ width: Math.max(1440, width * 2 + 40), height: 700 });
		await page.goto(`/?screen=panehead&${query}`);
		await page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head').waitFor();
		await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-ready]').waitFor({ state: 'attached' });
	}

	async function probe(page: Page) {
		return page.locator('[data-pdmux-pane="p1"] .pdmux-pane-head').evaluate((element) => {
			const box = element.getBoundingClientRect();
			const drawn = [...element.querySelectorAll('*')].filter((node) => !node.closest('[data-pdmux-measure]') && node.getClientRects().length > 0);
			const outside = drawn
				.filter((node) => {
					const rect = node.getBoundingClientRect();
					return rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5 || rect.left < box.left - 0.5 || rect.right > box.right + 0.5;
				})
				.map((node) => node.getAttribute('class') ?? node.tagName);
			const caption = element.querySelector<HTMLElement>('.pdmux-pane-caption')!.getBoundingClientRect();
			const tagsBox = element.querySelector<HTMLElement>('[data-pdmux-tags]')?.getBoundingClientRect();
			const chips = [...element.querySelectorAll<HTMLElement>('[data-pdmux-tags-row] .pdmux-pane-tag:not(.pdmux-pane-tag-more)')].map((node) => {
				const rect = node.getBoundingClientRect();
				const text = node.querySelector<HTMLElement>('.pdmux-pane-tag-text');
				const style = getComputedStyle(node);
				return {
					run: node.hasAttribute('data-pdmux-run-chip'),
					text: (text ?? node).textContent ?? '',
					icon: node.querySelector('svg') !== null,
					width: rect.width,
					height: rect.height,
					top: rect.top,
					background: style.backgroundColor,
					// Whole, or the chip's own ellipsis at its 120px cap; never cut by the head or a neighbour.
					cut: text ? text.scrollWidth > text.clientWidth + 0.5 : node.scrollWidth > node.clientWidth + 0.5,
					past: (tagsBox ? rect.right > tagsBox.right + 0.5 : false) || rect.right > caption.right + 0.5,
					interactive: node.matches('a, button, [role=button], [tabindex]') || node.querySelector('a, button') !== null,
					title: node.getAttribute('title'),
				};
			});
			const more = element.querySelector<HTMLElement>('[data-pdmux-tags-more]');
			const name = element.querySelector<HTMLElement>('.pdmux-pane-name');
			return {
				height: box.height,
				outside,
				chips,
				more: more?.textContent ?? null,
				moreInside: more && tagsBox ? more.getBoundingClientRect().right <= Math.min(tagsBox.right, caption.right) + 0.5 : true,
				nameWidth: name?.getBoundingClientRect().width ?? 0,
				label: element.getAttribute('aria-label') ?? '',
				title: element.getAttribute('title') ?? '',
			};
		});
	}

	for (const [state, extra] of STATES) {
		test(`[TC-PDUI-320] one line with the longest subject, four run tags and six tags of its own at 270, 420 and 900 (${state})`, async ({ page }, testInfo) => {
			// Warm the page first: the first load of a page is its own case (TC-PDUI-333).
			await open(page, 'w=420&run=1&runlabel=8&runtags=0&tags=0&name=12&focus=p3', 420);
			const lines: string[] = [];
			for (const width of [270, 420, 900]) {
				await open(page, `w=${width}&run=1&runlabel=300&runtags=4&tags=6&name=64&focus=p3${extra}`, width);
				const head = await probe(page);
				const where = `${state} pane ${width}px`;
				expect(head.height, `${where}: head height`).toBe(28);
				expect(head.outside, `${where}: everything is inside the head`).toEqual([]);
				expect(head.nameWidth, `${where}: the name keeps its floor`).toBeGreaterThanOrEqual(63.5);
				for (const chip of head.chips) {
					expect(chip.past, `${where}: ${chip.text} runs past its box`).toBe(false);
					expect(chip.height, `${where}: chip height`).toBe(18);
					expect(chip.width, `${where}: ${chip.text} is within its cap`).toBeLessThanOrEqual(120.5);
					if (chip.cut) {
						expect(chip.width, `${where}: ${chip.text} is cut but not at its cap`).toBeGreaterThanOrEqual(119.5);
						expect(chip.title).toContain(chip.text);
					}
				}
				if (width === 270) expect(head.chips, `${where}: no half chip where no room is left`).toEqual([]);
				const hidden = 11 - head.chips.length;
				// "+N" is what the line keeps at every width, 270px included (the run's chips counted).
				if (hidden > 0) expect(head.more, `${where}: "+N" counts what is folded, the run's chips included`).toBe(`+${hidden}`);
				expect(head.moreInside, `${where}: "+N" inside its box`).toBe(true);
				// Nothing is lost to a reader: the whole list is in the name and the tooltip.
				for (const word of ['acme/storefront-checkout#4812', 'needs review', 'PR 4812', 'needs-review-before-friday']) {
					expect(head.label, `${where}: accessible name lists ${word}`).toContain(word);
					expect(head.title, `${where}: tooltip lists ${word}`).toContain(word);
				}
				lines.push(`${where}: chips=${head.chips.length} ${head.more ?? 'no +N'} name=${Math.round(head.nameWidth)}px`);
				if (width === 420) await page.locator('[data-harness="panehead"]').screenshot({ path: testInfo.outputPath(`${state}-420.png`) });
			}
			console.log(lines.join('\n'));
		});
	}

	test('[TC-PDUI-321] the run chip comes first, then its tags, then the person\'s; the run\'s carry an icon and no colour of their own', async ({ page }) => {
		await open(page, 'w=1200&run=1&runtags=2&tags=3&name=20&focus=p3', 1200);
		const head = await probe(page);
		expect(head.chips.map((chip) => [chip.run, chip.text])).toEqual([
			[true, 'acme/app#7'],
			[true, 'plan'],
			[true, 'pass 2 of 3'],
			[false, 'production-eu-west-1'],
			[false, 'on-call'],
			[false, 'customer-facing-checkout'],
		]);
		for (const chip of head.chips) expect(chip.icon, `${chip.text}: the icon is what sets the run's chips apart`).toBe(chip.run);
		// Not a colour: the run's chips are transparent, a person's tags carry the colour they chose.
		for (const chip of head.chips) {
			if (chip.run) expect(chip.background, `${chip.text}: a run's chip has no colour of its own`).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
			else expect(chip.background, `${chip.text}`).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
		}
		expect(new Set(head.chips.map((chip) => chip.top)).size, 'one row').toBe(1);
	});

	test('[TC-PDUI-322] the run\'s chips are labels, not controls', async ({ page }) => {
		await open(page, 'w=900&run=1&runtags=1&tags=0&name=20&focus=p3', 900);
		const head = await probe(page);
		expect(head.chips.filter((chip) => chip.run).length).toBe(2);
		for (const chip of head.chips) expect(chip.interactive, `${chip.text} takes no focus and holds no link or button`).toBe(false);
	});

	test('[TC-PDUI-323] "+N" is the last thing of the tags when anything is folded, with the run\'s chips counted', async ({ page }) => {
		await open(page, 'w=700&run=1&runlabel=40&runtags=4&tags=6&name=64&focus=p3', 700);
		const head = await probe(page);
		expect(head.more, 'the head folded something and says how many').not.toBeNull();
		expect(head.chips.length + Number(head.more!.slice(1))).toBe(11);
		const order = await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-row]').evaluate((row) => [...row.children].map((node) => node.hasAttribute('data-pdmux-tags-more')));
		expect(order.at(-1), '"+N" is last').toBe(true);
		expect(order.slice(0, -1).every((isMore) => !isMore)).toBe(true);
	});

	test('[TC-PDUI-331] the run chip is the last chip to fold: no other tag is drawn without it, and it is whole where a head has room', async ({ page }) => {
		test.setTimeout(120_000);
		const lines: string[] = [];
		for (const width of [270, 330, 390, 480, 600, 900]) {
			await open(page, `w=${width}&run=1&runlabel=8&runtags=2&tags=3&name=12&focus=p3`, width);
			const head = await probe(page);
			const where = `${width}px`;
			expect(head.outside, `${where}: nothing outside the head`).toEqual([]);
			expect(head.height, `${where}: one line`).toBe(28);
			// Another tag is never drawn while the run chip is folded.
			if (head.chips.length > 0) expect(head.chips[0]!.run, `${where}: the first chip drawn is the run's`).toBe(true);
			// The run chip is whole (an 8-character subject never reaches its 120px cap).
			if (head.chips.length > 0) expect(head.chips[0]!.cut, `${where}: the run chip is whole`).toBe(false);
			// Where the pane has room for a name, the chip and "+N" it is drawn.
			if (width >= 390) expect(head.chips[0]?.run, `${where}: the run chip is drawn`).toBe(true);
			// Everything the head holds is still named.
			expect(head.label, `${where}: accessible name lists the run`).toContain('acme/sto');
			lines.push(`${where}: chips=${head.chips.length} ${head.more ?? 'no +N'} name=${Math.round(head.nameWidth)}px`);
		}
		console.log(lines.join('\n'));
	});

	test('[TC-PDUI-332] a person who typed into the session has not taken it: the run chip stays', async ({ page }) => {
		await open(page, 'w=900&run=1&runtags=2&tags=2&name=20&intervened=1&focus=p3', 900);
		const head = await probe(page);
		expect(head.chips.filter((chip) => chip.run).length, 'the run chip and its tags stay').toBe(3);
		expect(head.label).toContain('acme/app#7');
	});

	test('[TC-PDUI-325] the terminal keeps the room it had: the head is one line with or without the run', async ({ page }) => {
		const body = async (query: string) => {
			await open(page, `w=700&${query}&tags=6&name=64&focus=p3`, 700);
			return page.locator('[data-pdmux-pane="p1"]').evaluate((pane) => {
				const head = pane.querySelector('.pdmux-pane-head')!.getBoundingClientRect();
				const rect = pane.getBoundingClientRect();
				return { head: head.height, share: Math.round(((rect.height - head.height) / rect.height) * 1000) / 1000, paneHeight: rect.height };
			});
		};
		const without = await body('run=0');
		const withRun = await body('run=1&runlabel=300&runtags=4');
		expect(withRun.head).toBe(without.head);
		expect(withRun.share, 'share of the pane the terminal takes').toBe(without.share);
		console.log(`terminal share of the pane: without ${without.share}, with ${withRun.share}`);
	});

	/**
	 * A held session in a four-pane grid on a touch tablet (600 and 626 wide: a pane about 400px with 44px
	 * buttons) and on a mouse at the same caption: "+N" and the name at its 64px floor stay, with the run's chip,
	 * a person's tags and the lock of a held session (the spare marks go first).
	 */
	for (const [pointer, widths] of [['mouse', [285, 300]], ['touch', [400, 420]]] as const) {
		test.describe(`${pointer} held`, () => {
			test.use({ hasTouch: pointer === 'touch' });
			test(`[TC-PDUI-333] a held session keeps the name at its floor and "+N" with the run chip (${pointer})`, async ({ page }) => {
				for (const width of widths) {
					for (const query of [`w=${width}&run=1&runlabel=8&runtags=0&tags=3&name=46`, `w=${width}&run=1&runlabel=8&runtags=2&tags=3&name=46`]) {
						await open(page, query, width);
						const head = await probe(page);
						const where = `${pointer} ${width}px (${query.includes('runtags=2') ? 'run tags' : 'chip only'})`;
						expect(head.chips.length + (head.more ? 1 : 0), `${where}: the head lost its tags: no chip and no "+N"`).toBeGreaterThanOrEqual(1);
						expect(head.nameWidth, `${where}: the name is under its 64px floor`).toBeGreaterThanOrEqual(63.5);
						expect(head.moreInside, `${where}: "+N" is cut`).toBe(true);
						expect(head.outside, `${where}: drawn outside the head`).toEqual([]);
						// A chip is drawn only with the count when anything else is hidden.
						if (head.chips.length > 0 && head.chips.length + (head.more ? Number(head.more.slice(1)) : 0) < (query.includes('runtags=2') ? 6 : 4)) {
							throw new Error(`${where}: the chips drawn and "+N" do not add up to the head's list`);
						}
						const hiddenCount = (query.includes('runtags=2') ? 6 : 4) - head.chips.length;
						if (hiddenCount > 0) expect(head.more, `${where}: something folded and no "+N"`).toBe(`+${hiddenCount}`);
					}
				}
			});
		});
	}

	/**
	 * The first load of a page (2026-12-14 review F4): the head is the same one second later, and nothing is
	 * drawn only because the pane's action buttons took the room (a fresh page has the first pane showing them:
	 * 134 of the 254px, so "+N" cannot fit beside the name; a warm page does not). The fit is not stale.
	 */
	test('[TC-PDUI-334] the first load of a page settles at once and its head is what the room allows', async ({ browser }) => {
		for (const query of ['w=270&run=1&runlabel=8&runtags=2&tags=3&name=12&focus=p3', 'w=270&run=0&tags=3&name=12&focus=p3']) {
			const context = await browser.newContext();
			const page = await context.newPage();
			await open(page, query, 270);
			const first = await probe(page);
			await page.waitForTimeout(1000);
			const settled = await probe(page);
			expect([first.more, first.chips.length, Math.round(first.nameWidth)], `${query}: first load against one second later`).toEqual([settled.more, settled.chips.length, Math.round(settled.nameWidth)]);
			// The room is what it is: with the buttons drawn the head keeps the name at its floor and nothing runs outside.
			expect(first.nameWidth, `${query}: the name keeps its floor`).toBeGreaterThanOrEqual(63.5);
			expect(first.outside, `${query}: nothing is drawn outside the head`).toEqual([]);
			await context.close();
		}
	});

	/**
	 * The 600px and 626px tablet on touch, four panes (a pane 272 and 285px wide; the app's three 44px buttons):
	 * "+N" is drawn whenever anything is hidden, with no run (an older defect: the base lost it at 272px with three
	 * tags), with the run's chip folded into it, and in the disconnected states. It has its tight form where the
	 * usual one has no room. The name keeps its 64px floor.
	 */
	test.describe('touch tablet', () => {
		test.use({ hasTouch: true });
		for (const [state, extra] of [['online', ''], ['reconnecting', '&reconnecting=1'], ['lost', '&lost=1']] as const) {
			test(`[TC-PDUI-335] [TC-PDUI-336] no run: "+N" stays at 272 and 285px; with a run the chip folds into it and the name says who holds the session (${state})`, async ({ page }) => {
				for (const width of [272, 285]) {
					for (const [label, query, hidden] of [['no run', 'run=0&tags=3&name=12', 3], ['run, 3 tags', 'run=1&runlabel=8&runtags=0&tags=3&name=12', 4], ['run, 2 run tags', 'run=1&runlabel=8&runtags=2&tags=3&name=12', 6]] as const) {
						await open(page, `w=${width}&${query}&size=other${extra}`, width);
						await page.mouse.move(1300, 650);
						const head = await probe(page);
						const where = `${state} ${width}px ${label}`;
						expect(head.outside, `${where}: nothing outside the head`).toEqual([]);
						expect(head.nameWidth, `${where}: the name keeps its floor`).toBeGreaterThanOrEqual(63.5);
						const folded = hidden - head.chips.length;
						if (folded > 0) expect(head.more, `${where}: something is hidden and "+N" is not drawn`).toBe(`+${folded}`);
						expect(head.moreInside, `${where}: "+N" is inside its box`).toBe(true);
						if (label !== 'no run' && head.chips.every((chip) => !chip.run)) {
							// [TC-PDUI-336] the chip is folded: the name of "+N" lists the run first and says it holds the session.
							const named = await page.locator('[data-pdmux-pane="p1"] [data-pdmux-tags-more]').getAttribute('aria-label');
							expect(named, `${where}: "+N" says a run holds the session`).toMatch(/^\u2068Held by a workflow run: acme\/sto\u2069 · /);
						}
					}
				}
			});
		}
	});
});
