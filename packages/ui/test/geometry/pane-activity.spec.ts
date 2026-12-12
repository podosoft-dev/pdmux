import { expect, test, type Locator } from '@playwright/test';

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator): Promise<Box> {
	const value = await locator.boundingBox();
	if (!value) throw new Error('Missing bounds');
	return value;
}

/**
 * The activity chip lives in the pane title beside the session's name and the pane's buttons.
 * A title row is a horizontal flex with a shrinking caption, which is exactly the shape that
 * once pressed a git log to 0px — so these measure that the name keeps room, nothing overlaps
 * the buttons, the row does not grow, and a narrow pane keeps only the icon.
 */
test.describe('[TC-PDAUTO-011] the activity chip fits the pane title', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	for (const mode of ['split2', 'split4', 'split9'] as const) {
		test(`keeps the name, the buttons and the row height in ${mode}`, async ({ page }, testInfo) => {
			await page.goto(`/?split=${mode}`);
			const plain = page.locator('[data-pdmux-pane]:not([hidden]) .pdmux-pane-head').first();
			await expect(plain).toBeVisible();
			const plainHeight = (await box(plain)).height;
			// What each pane's name had before any chip: the chip may not take that room. (In
			// split9 the panes are narrow enough that the name is already gone without it.)
			const plainNames = new Map<string, number>();
			for (const pane of await page.locator('[data-pdmux-pane]:not([hidden])').all()) {
				const id = await pane.getAttribute('data-pdmux-pane');
				const name = await pane.locator('.pdmux-pane-target').boundingBox();
				if (id) plainNames.set(id, name?.width ?? 0);
			}

			await page.goto(`/?split=${mode}&activity=ko`);
			const panes = page.locator('[data-pdmux-pane]:not([hidden])').filter({ has: page.locator('.pdmux-pane-activity') });
			await expect(panes.first()).toBeVisible();
			await page.screenshot({ path: testInfo.outputPath(`activity-${mode}.png`) });
			const count = await panes.count();
			expect(count).toBeGreaterThan(0);
			for (let index = 0; index < count; index++) {
				const pane = panes.nth(index);
				const chip = pane.locator('.pdmux-pane-activity');
				const head = pane.locator('.pdmux-pane-head');
				const name = pane.locator('.pdmux-pane-target');
				const acts = pane.locator('.pdmux-pane-acts');
				const [chipBox, headBox, nameBox, actsBox] = await Promise.all([box(chip), box(head), box(name), box(acts)]);
				expect(Math.abs(headBox.height - plainHeight), 'title row height').toBeLessThanOrEqual(1);
				const before = plainNames.get((await pane.getAttribute('data-pdmux-pane')) ?? '') ?? 0;
				expect(nameBox.width, 'session name width').toBeGreaterThanOrEqual(Math.min(before, 16) - 1);
				expect(chipBox.x + chipBox.width, 'chip ends before the buttons').toBeLessThanOrEqual(actsBox.x + 1);
				// The icon is whole: the chip never shrinks below it. (A working icon spins, so its
				// box is the rotated one — compare the laid-out width and the centre instead.)
				const svg = chip.locator('svg').first();
				const iconWidth = await svg.evaluate((node) => Number.parseFloat(getComputedStyle(node).width));
				const icon = await box(svg);
				const centre = icon.x + icon.width / 2;
				expect(iconWidth, 'icon width').toBeGreaterThanOrEqual(11);
				expect(chipBox.width, 'chip holds the icon').toBeGreaterThanOrEqual(iconWidth);
				expect(centre, 'icon centred inside the chip').toBeGreaterThan(chipBox.x + iconWidth / 2 - 1);
				expect(centre).toBeLessThan(chipBox.x + chipBox.width - iconWidth / 2 + 1);
				expect(chipBox.y).toBeGreaterThanOrEqual(headBox.y - 1);
				expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(headBox.y + headBox.height + 1);
			}
			// A waiting session says so on the whole title, not only in the chip.
			await expect(page.locator('[data-pdmux-pane][data-pdmux-attention="true"]:not([hidden])').first()).toBeVisible();
		});
	}

	test('keeps only the icon on a narrow pane, with the state in its name', async ({ page }, testInfo) => {
		// split4 beside the sidebar and the git dock: under the 360px container step.
		await page.goto('/?split=split4&activity=ko');
		const pane = page.locator('[data-pdmux-pane]:not([hidden])').filter({ has: page.locator('.pdmux-pane-activity') }).first();
		const chip = pane.locator('.pdmux-pane-activity');
		await expect(chip).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath('activity-narrow.png') });
		const width = (await box(pane)).width;
		expect(width, 'the pane is narrow enough to test').toBeLessThanOrEqual(360);
		expect(width, 'but not the narrowest step').toBeGreaterThan(220);
		await expect(chip.locator('.pdmux-pane-activity-text')).toBeHidden();
		expect((await box(chip)).width).toBeLessThanOrEqual(28);
		expect(await chip.getAttribute('aria-label')).toMatch(/확인 필요|작업 중/);
	});

	test('puts the state icon in place of the title icon on the narrowest pane', async ({ page }, testInfo) => {
		await page.goto('/?split=split9&activity=ko');
		const pane = page.locator('[data-pdmux-pane]:not([hidden])').filter({ has: page.locator('.pdmux-pane-activity') }).first();
		const chip = pane.locator('.pdmux-pane-activity');
		await expect(chip).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath('activity-narrowest.png') });
		expect((await box(pane)).width, 'the narrowest step').toBeLessThanOrEqual(220);
		await expect(pane.locator('.pdmux-pane-title-icon')).toBeHidden();
		const [chipBox, headBox, actsBox, captionBox] = await Promise.all([box(chip), box(pane.locator('.pdmux-pane-head')), box(pane.locator('.pdmux-pane-acts')), box(pane.locator('.pdmux-pane-caption'))]);
		expect(chipBox.x, 'first in the title').toBeLessThanOrEqual(captionBox.x);
		expect(chipBox.x).toBeGreaterThanOrEqual(headBox.x);
		expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(actsBox.x + 1);
		expect(await chip.locator('svg').first().evaluate((node) => Number.parseFloat(getComputedStyle(node).width))).toBeGreaterThanOrEqual(11);
		expect(chipBox.width).toBeGreaterThanOrEqual(12);
	});

	test('gives the name its room first, and shows the whole chip when there is room for it', async ({ page }, testInfo) => {
		const clipped = (locator: Locator): Promise<number> => locator.evaluate((node) => node.scrollWidth - node.clientWidth);
		for (const width of [1280, 1920]) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto('/?split=split2&activity=ko');
			const pane = page.locator('[data-pdmux-pane]:not([hidden])').filter({ has: page.locator('.pdmux-pane-activity') }).first();
			await pane.locator('.pdmux-pane-head').click({ position: { x: 4, y: 4 } });
			await expect(pane).toHaveAttribute('data-pdmux-zoomed', 'true');
			const chip = pane.locator('.pdmux-pane-activity');
			const word = chip.locator('.pdmux-pane-activity-word');
			const meta = chip.locator('.pdmux-pane-activity-meta');
			await expect(word).toHaveText('확인 필요');
			await expect(meta).toHaveText('Claude · Opus 5.5 · xhigh · 3분');
			await page.screenshot({ path: testInfo.outputPath(`activity-zoomed-${width}.png`) });
			// The session's name is never what gets cut while the chip can still give.
			expect(await clipped(pane.locator('.pdmux-pane-target')), `name clipped at ${width}`).toBeLessThanOrEqual(1);
			expect(await clipped(chip.locator('.pdmux-pane-activity-text')) <= 1 || (await clipped(meta)) > 0, 'the meta truncates before the word').toBe(true);
			const [chipBox, actsBox] = await Promise.all([box(chip), box(pane.locator('.pdmux-pane-acts'))]);
			expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(actsBox.x + 1);
			if (width === 1920) expect(await clipped(meta), 'the whole chip fits a wide pane').toBeLessThanOrEqual(1);
		}
	});

	test('never cuts the icon or reaches the buttons, at any window width', async ({ page }) => {
		// The chip shrinks before the name above 360px, so the widths just above that step are
		// where a zero floor cut the icon. Sweep the window so some pane lands there.
		// split4 holds the long EC2-style host name, whose caption is what squeezes the chip.
		const seen: number[] = [];
		for (let width = 1280; width <= 2240; width += 80) for (const mode of ['split2', 'split4']) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto(`/?split=${mode}&activity=ko`);
			const panes = page.locator('[data-pdmux-pane]:not([hidden])').filter({ has: page.locator('.pdmux-pane-activity') });
			await expect(panes.first()).toBeVisible();
			for (const pane of await panes.all()) {
				const chip = pane.locator('.pdmux-pane-activity');
				const [paneBox, chipBox, actsBox] = await Promise.all([box(pane), box(chip), box(pane.locator('.pdmux-pane-acts'))]);
				seen.push(Math.round(paneBox.width));
				const iconWidth = await chip.locator('svg').first().evaluate((node) => Number.parseFloat(getComputedStyle(node).width));
				expect(chipBox.width, `chip holds its icon in a ${Math.round(paneBox.width)}px pane`).toBeGreaterThanOrEqual(iconWidth + 12);
				expect(chipBox.x + chipBox.width, `chip ends before the buttons in a ${Math.round(paneBox.width)}px pane`).toBeLessThanOrEqual(actsBox.x + 1);
			}
		}
		expect(seen.some((width) => width > 360 && width < 460), `a pane just above the 360px step: ${seen.join(', ')}`).toBe(true);
	});

});

test.describe('[TC-PDAUTO-021] the host card summary fits its card', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('stays inside its card, under the name, folded or not', async ({ page }, testInfo) => {
		for (const width of [1280, 1024]) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto('/?activity=ko');
			const rows = page.locator('[data-pdmux-card-activity]');
			await expect(rows).toHaveCount(2);
			await page.screenshot({ path: testInfo.outputPath(`card-activity-${width}.png`) });
			for (const row of await rows.all()) {
				const rowBox = await box(row);
				const cardBox = await row.evaluate((node) => {
					const rect = (node.closest('.pdmux-card') as HTMLElement).getBoundingClientRect();
					return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
				});
				expect(rowBox.x).toBeGreaterThanOrEqual(cardBox.x);
				expect(rowBox.x + rowBox.width, 'inside the card').toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
				expect(await row.evaluate((node) => node.scrollWidth - node.clientWidth), 'nothing cut').toBeLessThanOrEqual(1);
				for (const part of await row.locator('[data-pdmux-activity]').all()) {
					const partBox = await box(part);
					expect(partBox.x + partBox.width, 'each part inside the card').toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
				}
			}
			await expect(rows.first().locator('[data-pdmux-activity="attention"]')).toContainText('확인 필요');
		}
		// Folded, "does anything need me" is all the card has left to say: the row stays.
		const longCard = page.locator('.pdmux-card').filter({ has: page.locator('[data-pdmux-activity="working"]') });
		await longCard.locator('.pdmux-card-fold').click();
		await expect(longCard).toHaveAttribute('data-pdmux-collapsed', 'true');
		const folded = longCard.locator('[data-pdmux-card-activity]');
		await expect(folded).toBeVisible();
		const [foldedRow, foldedCard] = await Promise.all([box(folded), box(longCard)]);
		expect(foldedRow.y + foldedRow.height, 'inside the folded card').toBeLessThanOrEqual(foldedCard.y + foldedCard.height);
		expect(foldedRow.height).toBeGreaterThan(10);
		await page.screenshot({ path: testInfo.outputPath('card-activity-folded.png') });
	});

});

test.describe('[TC-PDAUTO-012] the target picker words each session and finds the free ones', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('says each state on one line inside its row, at 310px and on a 320px phone', async ({ page }, testInfo) => {
		for (const width of [1280, 320]) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto('/?picker&activity=ko');
			const picker = page.locator('[data-pdmux-popover="target-picker"]');
			await expect(picker).toBeVisible();
			await page.waitForTimeout(300);
			await page.screenshot({ path: testInfo.outputPath(`picker-${width}.png`) });
			const pickerBox = await box(picker);
			expect(pickerBox.x + pickerBox.width, 'inside the screen').toBeLessThanOrEqual(width);
			const rows = picker.locator('[data-pdmux-session]');
			await expect(rows).toHaveCount(4);
			for (const row of await rows.all()) {
				const activity = row.locator('.pdmux-pick-activity');
				if (!(await activity.count())) continue;
				const [rowBox, lineBox] = await Promise.all([box(row), box(activity)]);
				expect(lineBox.height, 'one line (11px at 1.5)').toBeLessThanOrEqual(18);
				expect(lineBox.x).toBeGreaterThanOrEqual(rowBox.x);
				expect(lineBox.x + lineBox.width, 'inside the row').toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
				expect(lineBox.y, 'under the name').toBeGreaterThan(rowBox.y + 8);
			}
			// The quiet session (nothing reported) has no line and stays one row high.
			const quiet = await box(picker.locator('[data-pdmux-session="quiet"]'));
			const spare = await box(picker.locator('[data-pdmux-session="spare"]'));
			expect(quiet.height).toBeLessThan(spare.height);
			await picker.locator('[data-pdmux-filter="free"]').click();
			await expect(rows).toHaveCount(1);
			await expect(rows.first()).toHaveAttribute('data-pdmux-session', 'spare');
		}
	});
});
