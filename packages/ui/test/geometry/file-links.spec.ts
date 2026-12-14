import { expect, test, type Page } from '@playwright/test';
import { FILE_LINK_DOUBLE_CLICK_MS } from '../../src/adapters/terminal-file-links.js';

/**
 * File links in the real terminal surface (`createXtermSurface`, real xterm.js, real mouse
 * events), with the host stubbed in `file-links.ts`. Each behaviour of the contract is checked
 * by what was asked, opened, copied and sent — a link that does nothing passes no test here.
 */
type Target = { file: string; temp?: true; line?: number; column?: number };
type Answers = Record<string, string | { temp: string }>;
type Links = {
	answers: Answers;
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

async function print(page: Page, lines: string[], answers: Answers = {}): Promise<void> {
	await links(page, (l, arg: { lines: string[]; answers: Answers }) => {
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

const GLUE_PATH = '/tmp/claude-1000/s/scratchpad/auto-1214/notes.md';

test.describe('[TC-PDUI-293] text glued to the end of a path', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test.beforeEach(async ({ page }) => {
		await open(page);
	});

	test('a Korean particle stuck to the path does not stop it linking', async ({ page }) => {
		await print(page, [`wrote ${GLUE_PATH}\uc5d0 \uc800\uc7a5\ud588\ub2e4`], { [GLUE_PATH]: 'proj/notes.md' });
		await hover(page, 20, 0);
		// The link is the path: the glued particle is not underlined.
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(GLUE_PATH);
		// The whole word and the cut one are asked about in one request.
		expect((await state(page)).requests).toEqual([[`${GLUE_PATH}\uc5d0`, GLUE_PATH]]);
		await page.keyboard.down('Control');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Control');
		expect((await state(page)).opened).toEqual([{ file: 'proj/notes.md' }]);
	});

	test('a click on the glued text beside a path is not a click on the link', async ({ page }) => {
		await print(page, [`wrote ${GLUE_PATH}\uc5d0 \uc800\uc7a5\ud588\ub2e4`], { [GLUE_PATH]: 'proj/notes.md' });
		await hover(page, 20, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(GLUE_PATH);
		// The cell of the particle, just past the path.
		await hover(page, 6 + GLUE_PATH.length, 0);
		await page.waitForTimeout(300);
		expect(await links(page, (l) => l.pointer())).toBe(false);
	});

	test('a particle and a comma, full-width punctuation and a line range after the path', async ({ page }) => {
		const lines = [
			`a ${GLUE_PATH}\ub97c, b`,
			`b ${GLUE_PATH}\u3002`,
			`c ${GLUE_PATH}:14-17\ub97c \ubd24\ub2e4`,
		];
		await print(page, lines, { [GLUE_PATH]: 'proj/notes.md' });
		for (let row = 0; row < lines.length; row += 1) {
			await hover(page, 20, row);
			await expect.poll(() => links(page, (l) => l.underlined()), { message: `row ${row}` }).not.toBe('');
			await page.keyboard.down('Control');
			await page.mouse.down();
			await page.mouse.up();
			await page.keyboard.up('Control');
			await page.mouse.move(0, 400);
			await page.waitForTimeout(50);
		}
		expect((await state(page)).opened).toEqual([
			{ file: 'proj/notes.md' },
			{ file: 'proj/notes.md' },
			{ file: 'proj/notes.md', line: 14 },
		]);
	});

	test('a file with a Korean name still links as the whole word', async ({ page }) => {
		const real = '~/\uba54\ubaa8/\uacc4\ud68d.md';
		await print(page, [`see ${real} now`], { [real]: '\uba54\ubaa8/\uacc4\ud68d.md' });
		await hover(page, 10, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(real);
		// Nothing was added to ask about.
		expect((await state(page)).requests).toEqual([[real]]);
	});
});

test.describe('[TC-PDUI-294] a path the program split over two rows', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const WHOLE = '/tmp/claude-1000/s/scratchpad/auto-1214/claude-home-writes.md';
	const dash = WHOLE.lastIndexOf('claude-') + 7;
	const slash = WHOLE.lastIndexOf('/') + 1;

	test.beforeEach(async ({ page }) => {
		await open(page);
	});

	async function opensOnce(page: Page, col: number, row: number): Promise<void> {
		await hover(page, col, row);
		await expect.poll(() => links(page, (l) => l.underlined())).not.toBe('');
		const text = await links(page, (l) => l.underlined());
		expect(text, 'both halves are underlined').toContain('home-writes.md'.slice(-8));
		await page.keyboard.down('Control');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Control');
		await page.waitForTimeout(100);
		expect((await state(page)).opened).toEqual([{ file: 'proj/home-writes.md' }]);
	}

	const shapes: [string, string[]][] = [
		['a split after a dash, with an indent', [`  wrote ${WHOLE.slice(0, dash)}`, `    ${WHOLE.slice(dash)}`]],
		['a split right after a slash', [`  wrote ${WHOLE.slice(0, slash)}`, `    ${WHOLE.slice(slash)}`]],
		['a continuation behind a gutter bar', [`  wrote ${WHOLE.slice(0, dash)}`, `  \u2502 ${WHOLE.slice(dash)}`]],
		['a continuation with no indent', [`  wrote ${WHOLE.slice(0, dash)}`, WHOLE.slice(dash)]],
	];
	for (const [name, rows] of shapes) {
		test(`${name} is one link, from either row`, async ({ page }) => {
			await print(page, rows, { [WHOLE]: 'proj/home-writes.md' });
			await opensOnce(page, 20, 0);
			await links(page, (l) => l.reset());
			await page.mouse.move(0, 400);
			await page.waitForTimeout(100);
			await print(page, [], {});
			await hover(page, 8, 1);
			await expect.poll(() => links(page, (l) => l.underlined())).toContain('home-writes.md'.slice(-8));
			expect(await links(page, (l) => l.underlined())).toContain('claude-');
			await page.keyboard.down('Control');
			await page.mouse.down();
			await page.mouse.up();
			await page.keyboard.up('Control');
			await page.waitForTimeout(100);
			expect((await state(page)).opened, 'one open for one click').toEqual([{ file: 'proj/home-writes.md' }]);
		});
	}

	test('the halves are asked about alone as well as joined', async ({ page }) => {
		await print(page, [`  wrote ${WHOLE.slice(0, dash)}`, `    ${WHOLE.slice(dash)}`], { [WHOLE]: 'proj/home-writes.md' });
		await hover(page, 20, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).not.toBe('');
		const asked = (await state(page)).requests.flat();
		expect(asked).toContain(WHOLE);
		expect(asked).toContain(WHOLE.slice(0, dash));
	});

	test('a false join offers nothing and a half that is a file by itself still links', async ({ page }) => {
		await print(page, [`  see ${WHOLE.slice(0, slash)}`, '    The next sentence', 'README.md'], { 'README.md': 'proj/README.md' });
		await hover(page, 12, 0);
		await page.waitForTimeout(500);
		expect(await links(page, (l) => l.underlined())).toBe('');
		expect((await state(page)).requests.flat()).not.toContain(`${WHOLE.slice(0, slash)}The`);
		await hover(page, 3, 2);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('README.md');
	});

	test('a half that is a file by itself next to a row that would join keeps its own link', async ({ page }) => {
		await print(page, ['  dir/', '  README.md'], { 'README.md': 'proj/README.md' });
		await hover(page, 5, 1);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe('README.md');
		expect((await state(page)).requests.flat()).toContain('dir/README.md');
	});

	test('the terminal\'s own soft wrap is unchanged: one request, one link', async ({ page }) => {
		const cols = await links(page, (l) => l.cols);
		const path = `${'deep-directory/'.repeat(Math.ceil((cols + 10) / 15))}end.ts`;
		await print(page, [path], { [path]: 'proj/end.ts' });
		await hover(page, 2, 1);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(path);
		expect((await state(page)).requests).toEqual([[path]]);
	});

	test('rows of ordinary prose that end in a path-like word ask for nothing extra', async ({ page }) => {
		const rows = [
			'the agent reads the settings from docs/',
			'and then compares it with src/',
			'which takes a minute and ends in read/write',
			'while the next row is plain words',
		];
		await print(page, rows, {});
		for (let row = 0; row < rows.length; row += 1) {
			for (let col = 2; col < 60; col += 5) {
				await hover(page, col, row);
				await page.waitForTimeout(150);
			}
		}
		// Only the words that were candidates before; no half is joined to the first word of the next row.
		expect((await state(page)).requests.flat()).toEqual(['read/write']);
	});

	test('a miss for a join is remembered, as any miss is', async ({ page }) => {
		await print(page, [`  wrote ${WHOLE.slice(0, dash)}`, `    ${WHOLE.slice(dash)}`], {});
		const visit = async (): Promise<void> => {
			await hover(page, 2, 5);
			await page.waitForTimeout(50);
			await hover(page, 20, 0);
			await page.waitForTimeout(450);
		};
		await visit();
		await visit();
		await visit();
		// Asked once; inside the miss window the three words (the join and its two halves) are not asked again.
		expect((await state(page)).requests).toHaveLength(1);
		expect((await state(page)).requests.flat()).toContain(WHOLE);
	});
});

test.describe('[TC-PDUI-293] [TC-PDUI-294] a tap opens what a click opens', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');
	test.use({ hasTouch: true });

	test('a tap on a path with a glued particle opens the path', async ({ page }) => {
		await open(page);
		await print(page, [`wrote ${GLUE_PATH}\uc5d0 \uc800\uc7a5`], { [GLUE_PATH]: 'proj/notes.md' });
		const point = await at(page, 20, 0);
		await page.touchscreen.tap(point.x, point.y);
		await expect.poll(async () => (await state(page)).opened).toEqual([{ file: 'proj/notes.md' }]);
		expect((await state(page)).requests).toEqual([[`${GLUE_PATH}\uc5d0`, GLUE_PATH]]);
	});

	test('a tap on either half of a path split over two rows opens the joined path', async ({ page }) => {
		await open(page);
		const whole = '/tmp/claude-1000/s/scratchpad/auto-1214/claude-home-writes.md';
		const cut = whole.lastIndexOf('claude-') + 7;
		await print(page, [`  wrote ${whole.slice(0, cut)}`, `    ${whole.slice(cut)}`], { [whole]: 'proj/home-writes.md' });
		for (const [col, row] of [[20, 0], [8, 1]] as const) {
			await links(page, (l) => l.reset());
			const point = await at(page, col, row);
			await page.touchscreen.tap(point.x, point.y);
			await expect.poll(async () => (await state(page)).opened, { message: `row ${row}` }).toEqual([{ file: 'proj/home-writes.md' }]);
			await page.waitForTimeout(100);
		}
	});
});

const TEMP_PATH = '/tmp/claude-1000/s/scratchpad/auto-1214/notes.md';

test.describe('[TC-PDUI-295] [TC-PDUI-296] [TC-PDUI-297] a file under the temporary folder', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('[TC-PDUI-295] an absolute path the host names as a temp file is a link that opens it as one', async ({ page }) => {
		await open(page);
		await print(page, [`wrote ${TEMP_PATH}`], { [TEMP_PATH]: { temp: TEMP_PATH } });
		await hover(page, 20, 0);
		await expect.poll(() => links(page, (l) => l.underlined())).toBe(TEMP_PATH);
		await page.keyboard.down('Control');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Control');
		// The FULL absolute path, flagged: the viewer must read it from the temporary folder, not the home.
		expect((await state(page)).opened).toEqual([{ file: TEMP_PATH, temp: true }]);
	});

	test('[TC-PDUI-296] the same path with no answer from the host is not a link', async ({ page }) => {
		await open(page);
		await print(page, [`wrote ${TEMP_PATH}`]);
		await hover(page, 20, 0);
		await expect.poll(async () => (await state(page)).requests).toEqual([[TEMP_PATH]]);
		await page.waitForTimeout(200);
		expect(await links(page, (l) => l.underlined())).toBe('');
		expect(await links(page, (l) => l.pointer())).toBe(false);
	});

	test.describe('on touch', () => {
		test.use({ hasTouch: true });

		test('[TC-PDUI-297] a tap opens a temp file the way a click does', async ({ page }) => {
			await open(page);
			await print(page, [`wrote ${TEMP_PATH}`], { [TEMP_PATH]: { temp: TEMP_PATH } });
			const point = await at(page, 20, 0);
			await page.touchscreen.tap(point.x, point.y);
			await expect.poll(async () => (await state(page)).opened).toEqual([{ file: TEMP_PATH, temp: true }]);
		});
	});
});
