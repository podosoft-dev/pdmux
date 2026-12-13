import { expect, test, type Page } from '@playwright/test';
import { FILE_LINK_DOUBLE_CLICK_MS } from '../../src/adapters/terminal-file-links.js';

/**
 * File links in the real terminal surface (`createXtermSurface`, real xterm.js, real mouse
 * events), with the host stubbed in `file-links.ts`. Each behaviour of the contract is checked
 * by what was asked, opened, copied and sent — a link that does nothing passes no test here.
 */
type Target = { file: string; line?: number; column?: number };
type Links = {
	answers: Record<string, string>;
	requests: string[][];
	opened: Target[];
	sent: string[];
	copied: string[];
	cols: number;
	setDelay(ms: number): void;
	write(data: string): Promise<void>;
	cell(col: number, row: number): { x: number; y: number };
	underlined(): string;
	pointer(): boolean;
	reset(): void;
};

const links = <T>(page: Page, fn: (links: Links, arg: never) => T, arg?: unknown): Promise<T> =>
	page.evaluate(([body, value]) => {
		const run = new Function('links', 'arg', `return (${body})(links, arg);`) as (l: Links, a: unknown) => T;
		return run((window as unknown as { links: Links }).links, value);
	}, [fn.toString(), arg] as const);

async function open(page: Page): Promise<void> {
	await page.goto('/file-links.html');
	await page.waitForSelector('body[data-ready="true"]');
}

async function print(page: Page, lines: string[], answers: Record<string, string> = {}): Promise<void> {
	await links(page, (l, arg: { lines: string[]; answers: Record<string, string> }) => {
		Object.assign(l.answers, arg.answers);
		return l.write(arg.lines.join('\r\n'));
	}, { lines, answers });
}

async function at(page: Page, col: number, row: number): Promise<{ x: number; y: number }> {
	return links(page, (l, arg: [number, number]) => l.cell(arg[0], arg[1]), [col, row]);
}

async function hover(page: Page, col: number, row: number): Promise<void> {
	const point = await at(page, col, row);
	await page.mouse.move(point.x, point.y);
}

const state = (page: Page): Promise<{ requests: string[][]; opened: Target[]; sent: string[]; copied: string[] }> =>
	links(page, (l) => ({ requests: l.requests, opened: l.opened, sent: l.sent, copied: l.copied }));

/** Mouse reports in SGR form: `ESC [ < button ; col ; row M` (press) or `m` (release). */
const reports = (sent: string[]): string[] => sent.join('').match(/\x1b\[<\d+;\d+;\d+[Mm]/g) ?? [];

test.describe('[TC-PDFILE-046] printed file paths are links in the real terminal', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test.beforeEach(async ({ page }) => {
		await open(page);
	});

	test('a path is underlined only after the host confirms it, and a refused one never is', async ({ page }) => {
		await print(page, ['see src/app.ts:12 and missing.ts here'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 6, 0);
		// Before the rest delay nothing is asked and nothing is drawn.
		expect(await links(page, (l) => l.underlined())).toBe('');
		expect(await links(page, (l) => l.pointer())).toBe(false);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts:12');
		expect(await links(page, (l) => l.pointer())).toBe(true);
		// One request, for every candidate on the line.
		expect((await state(page)).requests).toEqual([['src/app.ts', 'missing.ts']]);
		await hover(page, 24, 0);
		await page.waitForTimeout(300);
		expect(await links(page, (l) => l.underlined())).toBe('');
		expect(await links(page, (l) => l.pointer())).toBe(false);
	});

	test('a sweep down a screen of names asks once, for the line it stops on', async ({ page }) => {
		const lines = Array.from({ length: 12 }, (_, index) => `file${index}.ts`);
		await print(page, lines, { 'file11.ts': 'p/file11.ts' });
		for (let row = 0; row < lines.length; row += 1) {
			await hover(page, 2, row);
			await page.waitForTimeout(30);
		}
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('file11.ts');
		expect((await state(page)).requests).toEqual([['file11.ts']]);
	});

	test('a miss is trusted for a moment only, a confirmed file for longer', async ({ page }) => {
		await print(page, ['later.ts', 'kept.ts', ''], { 'kept.ts': 'p/kept.ts' });
		const visit = async (row: number) => {
			await hover(page, 2, 2);
			await page.waitForTimeout(50);
			await hover(page, 2, row);
			await page.waitForTimeout(400);
		};
		await visit(0);
		await visit(1);
		await visit(0);
		await visit(1);
		// Inside the miss window nothing is asked again.
		expect((await state(page)).requests).toEqual([['later.ts'], ['kept.ts']]);
		await page.waitForTimeout(3_000);
		await visit(0);
		await visit(1);
		// After it the miss is asked about again (a host that timed out answers all-null); the
		// confirmed file is still known.
		expect((await state(page)).requests).toEqual([['later.ts'], ['kept.ts'], ['later.ts']]);
	});

	test('a plain click opens the file at its line and sends the shell nothing', async ({ page }) => {
		await print(page, ['error in src/app.ts:12:5 now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 12, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts:12:5');
		const pressed = Date.now();
		await page.mouse.down();
		await page.mouse.up();
		// It waits out the double-click interval, and no longer.
		await page.waitForTimeout(FILE_LINK_DOUBLE_CLICK_MS - 150);
		expect((await state(page)).opened).toEqual([]);
		await expect.poll(async () => (await state(page)).opened, { timeout: FILE_LINK_DOUBLE_CLICK_MS + 400 }).toEqual([{ file: 'proj/src/app.ts', line: 12, column: 5 }]);
		expect(Date.now() - pressed, 'a plain click opens within the interval plus a frame or two').toBeLessThan(FILE_LINK_DOUBLE_CLICK_MS + 400);
		expect((await state(page)).sent).toEqual([]);
	});

	test('a drag that starts on a link selects text and opens nothing', async ({ page }) => {
		await print(page, ['error in src/app.ts:12 now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 9, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts:12');
		const end = await at(page, 24, 0);
		await page.mouse.down();
		await page.mouse.move(end.x, end.y, { steps: 6 });
		await page.mouse.up();
		await page.waitForTimeout(FILE_LINK_DOUBLE_CLICK_MS + 200);
		const after = await state(page);
		expect(after.opened).toEqual([]);
		// The selection runs from the press to the release, through the link and past it.
		expect(after.copied.at(-1)).toMatch(/^src\/app\.ts:12 n/);
	});

	test('a double click selects the word and opens nothing', async ({ page }) => {
		await print(page, ['error in src/app.ts now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 13, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts');
		await page.mouse.dblclick((await at(page, 13, 0)).x, (await at(page, 13, 0)).y);
		await page.waitForTimeout(FILE_LINK_DOUBLE_CLICK_MS + 200);
		const after = await state(page);
		expect(after.opened).toEqual([]);
		// What xterm's word selection takes, as it always did.
		expect(after.copied.at(-1)).toBe('src/app.ts');
	});

	test('Ctrl+click opens at once, without waiting out the double-click interval', async ({ page }) => {
		await print(page, ['error in src/app.ts now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 13, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts');
		await page.keyboard.down('Control');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Control');
		// Well inside the interval a plain click waits.
		await page.waitForTimeout(FILE_LINK_DOUBLE_CLICK_MS / 3);
		expect((await state(page)).opened).toEqual([{ file: 'proj/src/app.ts' }]);
	});

	test('a path wrapped over two rows is one link', async ({ page }) => {
		const cols = await links(page, (l) => l.cols);
		const path = `${'deep-directory/'.repeat(Math.ceil((cols + 10) / 15))}end.ts`;
		await print(page, [path], { [path]: 'proj/end.ts' });
		// Hover the second row: the line is read from its first row.
		await hover(page, 2, 1);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(path);
		expect((await state(page)).requests).toEqual([[path]]);
		await hover(page, 3, 0);
		await page.mouse.down();
		await page.mouse.up();
		await expect.poll(async () => (await state(page)).opened).toEqual([{ file: 'proj/end.ts' }]);
	});

	test('with mouse reporting on, a click on a link opens it and is not reported; beside it, it is', async ({ page }) => {
		await print(page, ['\x1b[?1000h\x1b[?1006herror in src/app.ts now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 13, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts');
		await page.mouse.down();
		await page.mouse.up();
		await expect.poll(async () => (await state(page)).opened).toEqual([{ file: 'proj/src/app.ts' }]);
		expect(reports((await state(page)).sent)).toEqual([]);

		// Beside the link the program gets its click, press and release, as before.
		const beside = await at(page, 30, 0);
		await page.mouse.click(beside.x, beside.y);
		await expect.poll(async () => reports((await state(page)).sent)).toEqual(['\x1b[<0;31;1M', '\x1b[<0;31;1m']);
		expect((await state(page)).opened).toHaveLength(1);
	});

	test('with mouse reporting on, a drag that starts on a link still reaches the program', async ({ page }) => {
		await print(page, ['\x1b[?1002h\x1b[?1006herror in src/app.ts now'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 13, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('src/app.ts');
		const end = await at(page, 30, 0);
		await page.mouse.down();
		await page.mouse.move(end.x, end.y, { steps: 4 });
		await page.mouse.up();
		await page.waitForTimeout(FILE_LINK_DOUBLE_CLICK_MS + 200);
		const after = await state(page);
		expect(after.opened).toEqual([]);
		const sent = reports(after.sent);
		// The press is handed back at the cell it happened on, then the drag and the release.
		expect(sent[0]).toBe('\x1b[<0;14;1M');
		expect(sent.at(-1)).toBe('\x1b[<0;31;1m');
	});
});

test.describe('[TC-PDFILE-047] a tap on a printed file path opens it', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ hasTouch: true });

	test('the tap focuses at once and the file opens when the host answers', async ({ page }) => {
		await open(page);
		await print(page, ['error in src/app.ts:3 now'], { 'src/app.ts': 'proj/src/app.ts' });
		await links(page, (l) => l.setDelay(400));
		const point = await at(page, 12, 0);
		await page.touchscreen.tap(point.x, point.y);
		// Focus did not wait for the host: the terminal has it while the question is out.
		expect(await page.evaluate(() => document.activeElement?.className ?? '')).toContain('xterm-helper-textarea');
		expect((await state(page)).opened).toEqual([]);
		await expect.poll(async () => (await state(page)).opened).toEqual([{ file: 'proj/src/app.ts', line: 3 }]);
		// Asked once, without the hover's rest delay, and not again by the tap's made-up mouse events.
		expect((await state(page)).requests).toEqual([['src/app.ts']]);
	});

	test('a tap beside a path opens nothing', async ({ page }) => {
		await open(page);
		await print(page, ['error in src/app.ts now'], { 'src/app.ts': 'proj/src/app.ts' });
		const point = await at(page, 2, 0);
		await page.touchscreen.tap(point.x, point.y);
		await page.waitForTimeout(700);
		expect((await state(page)).opened).toEqual([]);
		expect((await state(page)).requests).toEqual([]);
	});
});
