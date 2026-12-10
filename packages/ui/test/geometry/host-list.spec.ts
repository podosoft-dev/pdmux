import { expect, test, type Page } from '@playwright/test';

type Rect = { x: number; y: number; width: number; height: number; right: number; bottom: number };

type Row = {
	rect: Rect;
	borders: number[];
	shadow: string;
	radius: string;
	parts: Record<string, Rect | null>;
	bar: { height: number; width: number; left: number } | null;
};

/** Every host row in the column, with what a person sees of its box and its accent bar. */
async function rows(page: Page): Promise<{ rows: Row[]; tokenRadius: string; rule: string }> {
	return page.evaluate(() => {
		const rect = (el: Element | null) => {
			if (!el) return null;
			const box = el.getBoundingClientRect();
			return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
		};
		const cards = [...document.querySelectorAll<HTMLElement>('[data-pdmux-sidebar] .pdmux-card')];
		const probe = document.createElement('div');
		probe.className = 'pdmux';
		probe.style.borderRadius = 'var(--pdmux-radius-md)';
		document.body.append(probe);
		const tokenRadius = getComputedStyle(probe).borderRadius;
		probe.remove();
		// The row's own rule, as written: the colours and the corner come from tokens.
		let rule = '';
		for (const sheet of [...document.styleSheets]) {
			for (const css of [...sheet.cssRules]) {
				if (css instanceof CSSStyleRule && css.selectorText === '.pdmux-card') rule += css.style.cssText;
			}
		}
		return {
			tokenRadius,
			rule,
			rows: cards.map((card) => {
				const style = getComputedStyle(card);
				const before = getComputedStyle(card, '::before');
				const box = card.getBoundingClientRect();
				return {
					rect: rect(card)!,
					borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].map(Number.parseFloat),
					shadow: style.boxShadow,
					radius: style.borderRadius,
					parts: {
						head: rect(card.querySelector('.pdmux-card-head')),
						name: rect(card.querySelector('[data-pdmux-name]')),
						cog: rect(card.querySelector('.pdmux-cog')),
						panes: rect(card.querySelector('.pdmux-card-panes')),
						activity: rect(card.querySelector('.pdmux-card-activity')),
						update: rect(card.querySelector('.pdmux-card-update')),
					},
					bar:
						before.content === 'none' || before.content === 'normal'
							? null
							: { height: Number.parseFloat(before.height), width: Number.parseFloat(before.width), left: Number.parseFloat(before.left) + box.x },
				};
			}),
		};
	});
}

/**
 * The host list is a list of rows, not a stack of bordered boxes (2026-12-10 redesign). What a
 * person reads off it — the host's name, its connection, ⚙, the terminal numbers, the status
 * line, the update notice — has to stay inside its row, and a row whose host wants a person
 * carries a bar down its whole left edge.
 */
test.describe('[TC-PDUI-255] the host list is flat rows with an accent for attention', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('rows share one width, carry no box, and hold their content', async ({ page }, testInfo) => {
		await page.goto('/?activity=ko');
		await expect(page.locator('[data-pdmux-sidebar] .pdmux-card-activity').first()).toBeVisible();
		await page.locator('[data-pdmux-sidebar]').screenshot({ path: testInfo.outputPath('host-list.png') });
		const { rows: list, tokenRadius, rule } = await rows(page);
		expect(list.length).toBeGreaterThanOrEqual(2);

		const first = list[0]!.rect;
		for (const [index, row] of list.entries()) {
			const at = `row ${index}`;
			expect(Math.abs(row.rect.x - first.x), `${at} x`).toBeLessThanOrEqual(0.5);
			expect(Math.abs(row.rect.width - first.width), `${at} width`).toBeLessThanOrEqual(0.5);
			expect(row.borders, `${at} draws a border`).toEqual([0, 0, 0, 0]);
			expect(row.shadow, `${at} draws a shadow`).toBe('none');
			expect(row.radius, `${at} corner is not the token`).toBe(tokenRadius);
			for (const [name, part] of Object.entries(row.parts)) {
				if (!part || part.width === 0) continue;
				expect(part.x, `${at} ${name} left`).toBeGreaterThanOrEqual(row.rect.x - 0.5);
				expect(part.right, `${at} ${name} right`).toBeLessThanOrEqual(row.rect.right + 0.5);
				expect(part.y, `${at} ${name} top`).toBeGreaterThanOrEqual(row.rect.y - 0.5);
				expect(part.bottom, `${at} ${name} bottom`).toBeLessThanOrEqual(row.rect.bottom + 0.5);
			}
			expect(row.parts.name?.width ?? 0, `${at} name`).toBeGreaterThan(0);
			// Both harness hosts have a session waiting for an answer under `?activity`.
			expect(row.bar, `${at} has no accent bar`).not.toBeNull();
			expect(Math.abs(row.bar!.height - row.rect.height), `${at} bar is not the row's height`).toBeLessThanOrEqual(0.5);
			expect(row.bar!.width).toBe(3);
			expect(Math.abs(row.bar!.left - row.rect.x), `${at} bar is not on the left edge`).toBeLessThanOrEqual(0.5);
		}
		// Consecutive rows: the list gap, not a card margin.
		for (let index = 1; index < list.length; index++) {
			const gap = list[index]!.rect.y - list[index - 1]!.rect.bottom;
			expect(gap, `gap above row ${index}`).toBeGreaterThanOrEqual(0);
			expect(gap, `gap above row ${index}`).toBeLessThanOrEqual(4);
		}
		// Tokens only: no literal colour or corner in the row's own rule.
		expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
		expect(rule).toMatch(/border-radius:\s*var\(--pdmux-radius-md\)/);
	});

	test('a row with nothing waiting carries no bar', async ({ page }) => {
		await page.goto('/');
		await expect(page.locator('[data-pdmux-sidebar] .pdmux-card').first()).toBeVisible();
		const { rows: list } = await rows(page);
		expect(list.length).toBeGreaterThanOrEqual(2);
		for (const row of list) expect(row.bar).toBeNull();
	});
});
