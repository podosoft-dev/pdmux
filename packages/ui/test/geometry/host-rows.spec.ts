import { readFileSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';

/**
 * The host rows of the column, one per state a host can be in (`?screen=rows`): reachable,
 * down, unknown, waiting for a person, the machine asleep / starting / failed, an update
 * offered / incompatible / running, and a long name with twelve terminals.
 *
 * ⚠ THE ROW HAD FOUR LEFT EDGES AND NOTHING MEASURED IT. The grip at 0, the name at 60, the
 * update row at 8, the widget labels at 8 — and on a phone the terminal numbers at 60 under a
 * name at 68. Every spec was green: they asked whether each part was inside the card, never
 * where it started. These do (2026-12-10).
 */

type Catalog = {
	dash: { agent: { cardBadge: Record<'offer' | 'urgent' | 'busy', string> } };
	vm: { cardError: string; state: Record<string, string>; operation: Record<string, string> };
};
const catalog = (lang: 'ko' | 'en'): Catalog =>
	JSON.parse(readFileSync(new URL(`../../../../apps/web/src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), 'utf8')) as Catalog;

/** Every line of every row, by where it starts — the whole question of [TC-PDUI-256]. */
const rowEdges = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll<HTMLElement>('[data-harness=rows] .pdmux-card')].map((card) => {
			const rect = (el: Element) => el.getBoundingClientRect();
			const name = card.querySelector('[data-pdmux-name]') as HTMLElement;
			// The first part on each visual line of the meta line is where that line starts.
			// Grouped by vertical centre: a 12px icon and an 18px number on one line have different tops.
			const at = (el: Element) => ({ x: rect(el).left, y: Math.round((rect(el).top + rect(el).bottom) / 2) });
			const parts = [...card.querySelectorAll('[data-pdmux-card-meta] > *')].map(at);
			const lineStarts = [...new Set(parts.map((p) => p.y))].map((y) => Math.min(...parts.filter((p) => p.y === y).map((p) => p.x)));
			// Inside the panes group, a wrapped number starts its line too.
			const panes = [...card.querySelectorAll('[data-pdmux-panes] > *')].map(at);
			const paneStarts = [...new Set(panes.map((p) => p.y))].map((y) => Math.min(...panes.filter((p) => p.y === y).map((p) => p.x)));
			const labels = [...card.querySelectorAll('.pdmux-agent-label, .pdmux-metric-label')].map((el) => rect(el).left);
			const launcher = card.querySelector('.pdmux-launcher');
			const body = card.querySelector('[data-pdmux-card-body]');
			const head = card.querySelector('.pdmux-card-head') as HTMLElement;
			const meta = card.querySelector('[data-pdmux-card-meta]');
			const lineHeight = 18;
			return {
				id: card.dataset.pdmuxHost ?? '',
				card: rect(card).toJSON() as DOMRect,
				name: rect(name).toJSON() as DOMRect,
				nameText: name.textContent ?? '',
				nameClipped: name.scrollWidth - name.clientWidth,
				starts: [...lineStarts, ...paneStarts, ...labels, ...(launcher ? [rect(launcher).left] : [])],
				labelWidths: [...new Set([...card.querySelectorAll('.pdmux-agent-label, .pdmux-metric-label')].map((el) => Math.round(rect(el).width)))],
				body: body ? (rect(body).toJSON() as DOMRect) : null,
				rows: [...card.querySelectorAll('[data-pdmux-card-body] .pdmux-row, [data-pdmux-card-body] .pdmux-launcher')].map((el) => rect(el).toJSON() as DOMRect),
				// A folded row is its header and its meta line: count the meta's visual lines.
				lines: 1 + (meta ? Math.round(rect(meta).height / lineHeight) : 0),
				headHeight: rect(head).height,
			};
		}),
	);

test.describe('[TC-PDUI-256] one left edge per host row', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	for (const width of [1280, 320]) {
		for (const lang of ['ko', 'en'] as const) {
			const scheme = lang === 'en' ? 'dark' : 'light';
			test(`every line starts on the name's edge and the widgets stay in their block (${width}px, ${lang}, ${scheme})`, async ({ page }, testInfo) => {
				await page.setViewportSize({ width, height: 3000 });
				await page.emulateMedia({ colorScheme: scheme });
				for (const fold of ['0', '1']) {
					await page.goto(`/?screen=rows&lang=${lang}&fold=${fold}`);
					await page.waitForSelector('[data-harness=rows] .pdmux-card');
					if (scheme === 'dark') await page.evaluate(() => document.documentElement.classList.add('dark'));
					const rows = await rowEdges(page);
					await page.screenshot({ path: testInfo.outputPath(`rows-${width}-${lang}-${fold === '1' ? 'folded' : 'open'}.png`), fullPage: false, clip: { x: 0, y: 0, width: Math.min(width, 320), height: 2600 } });
					expect(rows).toHaveLength(11);
					for (const row of rows) {
						// ONE edge: every line of the row starts where the name does.
						for (const x of row.starts) expect(Math.abs(x - row.name.left), `${row.id}: a line starts at ${x - row.card.left}px, the name at ${row.name.left - row.card.left}px`).toBeLessThanOrEqual(0.5);
						// The two widget kinds share one label column.
						if (row.labelWidths.length) expect(row.labelWidths, `${row.id}: usage and resource labels differ in width`).toHaveLength(1);
						// The header stays one 24px line however long the name is.
						expect(row.headHeight).toBeLessThanOrEqual(26);
						// A real host name is shown whole; only the EC2 name is long enough to ellipsise.
						if (row.id === 'r-long') expect(row.nameClipped, 'the fixture must actually truncate').toBeGreaterThan(0);
						else expect(row.nameClipped, `${row.id}: "${row.nameText}" is cut`).toBeLessThanOrEqual(0);
						if (fold === '1') {
							expect(row.body, `${row.id}: a folded row still draws its widgets`).toBeNull();
							// Header + one meta line. Twelve terminals are allowed to wrap.
							if (row.id !== 'r-long') expect(row.lines, `${row.id}: a folded row is ${row.lines} lines`).toBeLessThanOrEqual(2);
						} else {
							// The widgets are ONE block inside the row, and every widget row inside it.
							const body = row.body!;
							expect(body, `${row.id}: no widget block`).not.toBeNull();
							expect(body.left).toBeGreaterThanOrEqual(row.card.left);
							expect(body.right).toBeLessThanOrEqual(row.card.right + 0.5);
							expect(body.bottom).toBeLessThanOrEqual(row.card.bottom + 0.5);
							expect(row.rows.length).toBeGreaterThan(0);
							for (const inner of row.rows) {
								expect(inner.left).toBeGreaterThanOrEqual(body.left);
								expect(inner.right).toBeLessThanOrEqual(body.right + 0.5);
								expect(inner.bottom).toBeLessThanOrEqual(body.bottom + 0.5);
							}
						}
					}
					// And one host's block ends before the next host begins.
					for (let i = 1; i < rows.length; i++) expect(rows[i]!.card.top, `${rows[i]!.id} overlaps the row above`).toBeGreaterThanOrEqual(rows[i - 1]!.card.bottom);
				}
			});
		}
	}

	test('on a fine pointer the grip and the ⚙ wait for the row, take no width, and still take focus', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 1600 });
		await page.goto('/?screen=rows&lang=ko&fold=1');
		const row = page.locator('[data-pdmux-host="r-online"]');
		await page.mouse.move(1200, 1500);
		const read = () =>
			row.evaluate((card) => {
				const op = (s: string) => Number(getComputedStyle(card.querySelector(s) as HTMLElement).opacity);
				const r = (s: string) => (card.querySelector(s) as HTMLElement).getBoundingClientRect();
				return { grip: op('[data-pdmux-grip]'), cog: op('.pdmux-cog'), name: r('[data-pdmux-name]').right, nameLeft: r('[data-pdmux-name]').left, cogLeft: r('.pdmux-cog').left, fold: r('[data-pdmux-fold]').left, gripRight: r('[data-pdmux-grip]').right, card: r('.pdmux-card-head').left };
			});
		await page.waitForTimeout(200);
		const rest = await read();
		expect(rest.grip, 'the grip shows on a row nobody points at').toBe(0);
		expect(rest.cog, 'the ⚙ shows on a row nobody points at').toBe(0);
		// At rest the ⚙ costs the name nothing: the name runs up to the chevron.
		expect(rest.name, 'the hidden ⚙ still takes the name width').toBeGreaterThan(rest.cogLeft);
		// The grip is outside the text column.
		expect(rest.gripRight).toBeLessThanOrEqual(rest.nameLeft);

		await row.hover();
		await page.waitForTimeout(200);
		const hover = await read();
		expect(hover.grip).toBe(1);
		expect(hover.cog).toBe(1);
		// Shown, the ⚙ does not sit on the name: the name steps back from it.
		expect(hover.name).toBeLessThanOrEqual(hover.cogLeft + 0.5);
		expect(hover.cogLeft).toBeLessThan(hover.fold);

		// The keyboard reaches both without a pointer.
		await page.mouse.move(1200, 1500);
		await row.locator('[data-pdmux-grip]').focus();
		await page.waitForTimeout(200);
		const focused = await read();
		expect(focused.grip).toBe(1);
		expect(focused.cog).toBe(1);
	});

	test('on touch the grip and the ⚙ are always there, and the ⚙ takes its own place', async ({ browser }, testInfo) => {
		const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, viewport: { width: 320, height: 1600 }, hasTouch: true, isMobile: true });
		const page = await context.newPage();
		await page.goto('/?screen=rows&lang=ko&fold=1');
		await page.waitForSelector('[data-harness=rows] .pdmux-card');
		expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'not emulating touch').toBe(true);
		const state = await page.locator('[data-pdmux-host="r-online"]').evaluate((card) => {
			const el = (s: string) => card.querySelector(s) as HTMLElement;
			return {
				grip: Number(getComputedStyle(el('[data-pdmux-grip]')).opacity),
				cog: Number(getComputedStyle(el('.pdmux-cog')).opacity),
				name: el('[data-pdmux-name]').getBoundingClientRect().right,
				cogBox: el('.pdmux-cog').getBoundingClientRect().toJSON() as DOMRect,
			};
		});
		await page.screenshot({ path: testInfo.outputPath('rows-touch.png') });
		await context.close();
		expect(state.grip).toBeGreaterThan(0.5);
		expect(state.cog).toBe(1);
		expect(state.name).toBeLessThanOrEqual(state.cogBox.left + 0.5);
		// A fingertip's box.
		expect(Math.min(state.cogBox.width, state.cogBox.height)).toBeGreaterThanOrEqual(44);
	});
});

test.describe('[TC-PDUI-257] what each host state looks like', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('the reach shapes differ without colour, and each badge survives a fold as a word', async ({ page }, testInfo) => {
		const words = catalog('ko');
		await page.setViewportSize({ width: 1280, height: 1600 });
		await page.goto('/?screen=rows&lang=ko&fold=1');
		await page.waitForSelector('[data-harness=rows] .pdmux-card');
		await page.screenshot({ path: testInfo.outputPath('rows-states.png'), clip: { x: 0, y: 0, width: 320, height: 900 } });

		// Reachability: FILL and DASH are the channel — read here with the colour ignored.
		const shape = (id: string) =>
			page.locator(`[data-pdmux-host="${id}"] .pdmux-state-dot`).evaluate((dot) => {
				const circle = dot.querySelector('circle') as SVGCircleElement;
				const style = getComputedStyle(circle);
				return { fill: style.fill, dash: style.strokeDasharray, name: dot.getAttribute('aria-label') };
			});
		const online = await shape('r-online');
		const offline = await shape('r-offline');
		const unknown = await shape('r-unknown');
		expect(online.fill, 'a reachable host draws a filled dot').not.toBe('none');
		expect(offline.fill, 'an unreachable host draws a ring').toBe('none');
		expect(offline.dash).toBe('none');
		expect(unknown.fill, 'a host nobody asks draws a ring').toBe('none');
		expect(unknown.dash, 'a host nobody asks is drawn exactly like an unreachable one').not.toBe('none');
		expect(new Set([online.name, offline.name, unknown.name]).size).toBe(3);

		// Badges, on a FOLDED column: each says its one word, and the whole sentence is its name.
		const badges = [
			{ id: 'r-asleep', selector: '[data-pdmux-power="asleep"]', word: words.vm.state.hibernated! },
			{ id: 'r-waking', selector: '[data-pdmux-power="busy"]', word: words.vm.operation.start! },
			{ id: 'r-power-error', selector: '[data-pdmux-power="error"]', word: words.vm.cardError },
			{ id: 'r-update', selector: 'button[data-pdmux-update="offer"]', word: words.dash.agent.cardBadge.offer },
			{ id: 'r-urgent', selector: 'button[data-pdmux-update="urgent"]', word: words.dash.agent.cardBadge.urgent },
			{ id: 'r-updating', selector: '[data-pdmux-update="busy"]', word: words.dash.agent.cardBadge.busy },
		];
		for (const badge of badges) {
			const row = page.locator(`[data-pdmux-host="${badge.id}"]`);
			await expect(row).toHaveAttribute('data-pdmux-collapsed', 'true');
			const mark = row.locator(badge.selector);
			await expect(mark, `${badge.id} lost its badge when folded`).toBeVisible();
			await expect(mark).toHaveText(badge.word);
			const geometry = await mark.evaluate((el) => {
				const box = el.getBoundingClientRect();
				const card = (el.closest('.pdmux-card') as HTMLElement).getBoundingClientRect();
				const name = (el.closest('.pdmux-card') as HTMLElement).querySelector('[data-pdmux-name]')!.getBoundingClientRect();
				return { label: el.getAttribute('aria-label') ?? '', height: box.height, right: box.right, card: card.right, top: box.top, nameBottom: name.bottom };
			});
			// The word is in the name (what is read aloud contains what is on screen), and the
			// name says more than the word.
			expect(geometry.label).toContain(badge.word);
			expect(geometry.label.length, `${badge.id}: the accessible name is only the word`).toBeGreaterThan(badge.word.length);
			// A badge, not a row: one line, inside the row, under the header.
			expect(geometry.height).toBeLessThanOrEqual(20);
			expect(geometry.right).toBeLessThanOrEqual(geometry.card + 0.5);
			expect(geometry.top).toBeGreaterThanOrEqual(geometry.nameBottom - 1);
		}
		// The update offer keeps its version in the name.
		expect(await page.locator('[data-pdmux-host="r-update"] button[data-pdmux-update]').getAttribute('aria-label')).toContain('0.1.42');
	});

	test('the accent bar is as tall as its row, folded and open', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 3000 });
		for (const fold of ['1', '0']) {
			await page.goto(`/?screen=rows&lang=en&fold=${fold}`);
			await page.waitForSelector('[data-harness=rows] .pdmux-card');
			const bars = await page.evaluate(() =>
				[...document.querySelectorAll<HTMLElement>('[data-harness=rows] .pdmux-card')].map((card) => ({
					id: card.dataset.pdmuxHost,
					accent: card.dataset.pdmuxAccent ?? null,
					bar: getComputedStyle(card, '::before').content === 'none' ? null : parseFloat(getComputedStyle(card, '::before').height),
					row: card.getBoundingClientRect().height,
				})),
			);
			const accented = bars.filter((bar) => bar.accent);
			expect(accented.map((bar) => bar.id)).toEqual(['r-attention', 'r-offline', 'r-asleep', 'r-waking', 'r-power-error', 'r-long']);
			for (const bar of accented) expect(Math.abs((bar.bar ?? 0) - bar.row), `${bar.id}: bar ${bar.bar}px on a ${bar.row}px row`).toBeLessThanOrEqual(0.5);
			// Nothing to say, no bar.
			for (const bar of bars.filter((b) => !b.accent)) expect(bar.bar).toBeNull();
		}
	});
});
