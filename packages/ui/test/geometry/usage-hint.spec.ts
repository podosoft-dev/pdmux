import { expect, test } from '@playwright/test';

/**
 * A usage row that carries the consumer's hint is as tall as one that does not, and its
 * sentence stays on the name's line, whatever size the consumer's control is.
 *
 * ⚠ THE TOUCH TARGET GREW THE ROW. The app draws the hint as a 24px button on a fine pointer
 * and a 44px one on touch. A margin sized for the 24px one let the 44px one set the row's
 * height (21px to 38px at 320px), and the sentence, centred, dropped below the name and count,
 * which sit at the top (2026-12-10). The rows are built here from the package's own classes so
 * the stylesheet is what is measured; the markup itself is covered in `test/cards.test.ts`.
 */
const enabled = Boolean(process.env.PDMUX_BROWSER_TEST);

test.describe('[TC-PDAUTO-028] the usage hint never changes its row', () => {
	test.skip(!enabled, 'set PDMUX_BROWSER_TEST=1 to run the browser geometry checks');

	test('a 24px and a 44px control keep the row one line tall and the sentence on the name line', async ({ page }) => {
		await page.goto('/');
		await page.waitForSelector('[data-pdmux-grid]');
		const rows = await page.evaluate(() => {
			const list = document.createElement('ul');
			list.className = 'pdmux pdmux-widget';
			list.style.cssText = 'position:fixed;left:0;top:0;width:243px;list-style:none;margin:0;padding:0';
			const row = (hint: number | null): HTMLElement => {
				const item = document.createElement('li');
				item.className = 'pdmux-row';
				item.dataset.pdmuxAgent = 'claude';
				item.innerHTML =
					'<span class="pdmux-agent-label">Claude</span><b class="pdmux-agent-count">2</b>' +
					'<span class="pdmux-meta" data-pdmux-empty="usage">no budget reported</span>';
				if (hint !== null) {
					const box = document.createElement('span');
					box.className = 'pdmux-usage-hint';
					box.innerHTML = `<button type="button" style="width:${hint}px;height:${hint}px;padding:0;border:0"></button>`;
					item.append(box);
				}
				list.append(item);
				return item;
			};
			const made = { none: row(null), pointer: row(24), touch: row(44) };
			document.body.append(list);
			const measure = (item: HTMLElement) => {
				const box = item.getBoundingClientRect();
				const top = (selector: string) => item.querySelector(selector)!.getBoundingClientRect().top - box.top;
				const button = item.querySelector('button')?.getBoundingClientRect();
				const meta = item.querySelector('.pdmux-meta')!.getBoundingClientRect();
				return {
					height: box.height,
					label: top('.pdmux-agent-label'),
					meta: top('.pdmux-meta'),
					offCentre: button ? Math.abs(button.top + button.height / 2 - (meta.top + meta.height / 2)) : 0,
				};
			};
			const result = { none: measure(made.none), pointer: measure(made.pointer), touch: measure(made.touch) };
			list.remove();
			return result;
		});
		for (const size of ['pointer', 'touch'] as const) {
			expect(Math.abs(rows[size].height - rows.none.height), `${size}: row height ${rows[size].height} vs ${rows.none.height}`).toBeLessThanOrEqual(0.5);
			// The sentence is smaller type than the name, so it never starts at the name's top;
			// what the hint must not do is move it from where it sits without one.
			expect(Math.abs(rows[size].meta - rows.none.meta), `${size}: the sentence starts ${rows[size].meta}px down, ${rows.none.meta}px without a hint`).toBeLessThanOrEqual(0.5);
			expect(rows[size].label, `${size}: the name moved`).toBe(rows.none.label);
			expect(rows[size].offCentre, `${size}: the control is off the sentence's line`).toBeLessThanOrEqual(1);
		}
	});
});

test.describe('[TC-PDWEB-140] the usage hint between two other rows', () => {
	test.skip(!enabled, 'set PDMUX_BROWSER_TEST=1 to run the browser geometry checks');

	test('a 44px control takes presses over its whole 44px, the part that lies over its neighbours too', async ({ page }) => {
		await page.goto('/');
		await page.waitForSelector('[data-pdmux-grid]');
		const pressed = await page.evaluate(() => {
			const list = document.createElement('ul');
			list.className = 'pdmux pdmux-widget';
			list.style.cssText = 'position:fixed;left:40px;top:40px;width:243px;list-style:none;margin:0;padding:0;z-index:9';
			const row = (name: string, hint: string): string =>
				`<li class="pdmux-row" data-pdmux-agent="${name}"><span class="pdmux-agent-label">${name}</span><b class="pdmux-agent-count">2</b>` +
				`<span class="pdmux-meta" data-pdmux-empty="usage">no budget reported</span>${hint}</li>`;
			list.innerHTML = row('gemini', '') + row('claude', '<span class="pdmux-usage-hint"><button type="button" style="width:44px;height:44px;padding:0;border:0"></button></span>') + row('codex', '');
			document.body.append(list);
			const button = list.querySelector('button')!;
			const box = button.getBoundingClientRect();
			const lands = (x: number, y: number): boolean => document.elementFromPoint(x, y) === button;
			const middle = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
			const count = (at: (step: number) => boolean): number => Array.from({ length: 44 }, (_, step) => at(step)).filter(Boolean).length;
			const result = { drawn: [box.width, box.height], across: count((step) => lands(box.left + step + 0.5, middle.y)), down: count((step) => lands(middle.x, box.top + step + 0.5)) };
			list.remove();
			return result;
		});
		expect(pressed).toEqual({ drawn: [44, 44], across: 44, down: 44 });
	});
});
