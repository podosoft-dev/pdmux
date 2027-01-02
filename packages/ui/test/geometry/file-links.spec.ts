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
	failNext(count: number): void;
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

test.describe('[TC-PDFILE-104] a web link a program marked opens at its address', () => {
	const link = (address: string): string => `\x1b]8;;${address}\x1b\\the docs\x1b]8;;\x1b\\`;

	async function press(page: Page, address: string): Promise<void> {
		await open(page);
		await print(page, [link(address)]);
		await hover(page, 2, 0);
		const point = await at(page, 2, 0);
		await page.mouse.click(point.x, point.y);
	}

	test('in a browser it gets a tab of its own, which does not know the page it came from', async ({ page, baseURL }) => {
		const asked: string[] = [];
		page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.accept(); });
		const opened = page.context().waitForEvent('page');
		const address = new URL('/file-links.html?docs', baseURL).href;
		await press(page, address);
		const tab = await opened;
		await tab.waitForURL(address);
		expect(await tab.evaluate(() => window.opener)).toBeNull();
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain(address);
		expect((await state(page)).sent).toEqual([]);
	});

	// The desktop app opens no window for a page. It reads the address that was asked for and hands it
	// to the browser, so an address set afterwards, on the window it refused, reaches nobody.
	test('where every window is refused, the address was in the question', async ({ page }) => {
		await page.addInitScript(() => {
			const calls: string[] = [];
			Object.assign(window, { asked: calls });
			window.open = (address) => { calls.push(String(address ?? '')); return null; };
		});
		page.on('dialog', (dialog) => void dialog.accept());
		await press(page, 'https://docs.example.test/start');
		await expect.poll(() => page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual(['https://docs.example.test/start']);
	});

	test('the answer "no" opens nothing', async ({ page }) => {
		const asked: string[] = [], opened: string[] = [];
		page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
		page.context().on('page', (tab) => opened.push(tab.url()));
		await press(page, 'https://docs.example.test/start');
		await expect.poll(() => asked.length).toBe(1);
		await page.waitForTimeout(300);
		expect(opened).toEqual([]);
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

test.describe('[TC-PDUI-293] a tap opens what a click opens', () => {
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

/**
 * ⚠ EACH PRINTED ROW IS ITS OWN LINK. Rows were once joined into one spelling ("…/README.md" + "next.txt"), and the
 * cut spelling of such a join was the first row's own path, which is a file: a click on the second row opened the row
 * above. Only the names that exist are answered as files here, as a real host answers.
 */
test.describe('[TC-PDFILE-055] a name on the row under a path is its own link', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const FIRST = '/tmp/proj/README.md';
	const KOREAN = '\uba54\ubaa8.txt';

	test.beforeEach(async ({ page }) => {
		await open(page);
	});

	async function click(page: Page, col: number, row: number): Promise<void> {
		await hover(page, col, row);
		await expect.poll(() => links(page, (l) => l.underlined())).not.toBe('');
		await page.keyboard.down('Control');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Control');
		await page.waitForTimeout(100);
	}

	for (const [name, second] of [['a non-ASCII name', KOREAN], ['an ASCII name', 'notes.txt']] as const) {
		test(`two names one per row: ${name} opens its own file`, async ({ page }) => {
			await print(page, [FIRST, second], { [FIRST]: 'proj/README.md', [second]: `proj/${second}` });
			await hover(page, 2, 1);
			await expect.poll(() => links(page, (l) => l.underlined())).toBe(second);
			await links(page, (l) => l.reset());
			await page.keyboard.down('Control');
			await page.mouse.down();
			await page.mouse.up();
			await page.keyboard.up('Control');
			await page.waitForTimeout(100);
			expect((await state(page)).opened).toEqual([{ file: `proj/${second}` }]);
			await links(page, (l) => l.reset());
			await page.mouse.move(0, 400);
			await page.waitForTimeout(100);
			await click(page, 6, 0);
			expect((await state(page)).opened.at(-1)).toEqual({ file: 'proj/README.md' });
		});
	}

	test('a file followed by a row that is not a file: the first links alone, the second has no link', async ({ page }) => {
		for (const next of ['42', 'hello', '$ ']) {
			await open(page);
			await print(page, [FIRST, next], { [FIRST]: 'proj/README.md' });
			await hover(page, 6, 0);
			await expect.poll(() => links(page, (l) => l.underlined())).toBe(FIRST);
			await page.mouse.move(0, 400);
			await links(page, (l) => l.reset());
			await hover(page, 1, 1);
			await page.waitForTimeout(400);
			expect(await links(page, (l) => l.underlined()), `the row "${next}" has no link`).toBe('');
		}
	});

	test('a list of names: three links, three files', async ({ page }) => {
		const rows = [FIRST, 'notes.txt', KOREAN];
		await print(page, rows, { [FIRST]: 'proj/README.md', 'notes.txt': 'proj/notes.txt', [KOREAN]: `proj/${KOREAN}` });
		const opened: string[] = [];
		for (let row = 0; row < rows.length; row += 1) {
			await page.mouse.move(0, 400);
			await links(page, (l) => l.reset());
			await page.waitForTimeout(80);
			await click(page, 3, row);
			opened.push(...(await state(page)).opened.map((target) => target.file));
		}
		expect(opened).toEqual(['proj/README.md', 'proj/notes.txt', `proj/${KOREAN}`]);
	});
});

/**
 * ⚠ NO QUESTION SPANS TWO PRINTED ROWS. Listings, columns, an error and the line under it, and a path a program broke
 * over two rows all print rows whose ends look like the front of a path; a joined spelling of any two of them is a
 * question about a file nobody printed, and a "yes" opens it. Every word of every row is rested on, and every path
 * asked must be printed whole on one row.
 */
test.describe('[TC-PDFILE-067] two adjacent rows never ask a joined spelling', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const screens: [string, string[]][] = [
		['a one-per-row listing', ['docs/', 'index.ts', 'src/']],
		['listing columns', ['README.md  docs/  src/', 'app.ts  index.ts']],
		['an error and the line under it', ['  Error in /x/config.js', '  on line 12']],
		['a path a program broke over two rows', ['  wrote /home/u/wt/src/very-long-', '    name.ts']],
		['a path ending in a slash over its file', ['  wrote /home/u/wt/', '    src/app/', '    index.ts']],
	];

	for (const [name, rows] of screens) {
		test(name, async ({ page }) => {
			await open(page);
			await print(page, rows);
			for (let row = 0; row < rows.length; row += 1) {
				for (const word of (rows[row] ?? '').matchAll(/\S+/gu)) {
					await hover(page, (word.index ?? 0) + Math.floor(word[0].length / 2), row);
					await page.waitForTimeout(200);
				}
			}
			const asked = (await state(page)).requests.flat();
			expect(asked.length, 'something was asked').toBeGreaterThan(0);
			for (const path of asked) expect(rows.some((one) => one.includes(path)), `"${path}" is printed whole on one row`).toBe(true);
		});
	}
});

/**
 * ⚠ A QUESTION THAT GOT NO ANSWER IS NOT A "NO". A failed request (a busy host, the request budget, a host that did
 * not answer in time) used to be remembered as "no file" for every path in it, so a word decided what it opened from an
 * answer nobody gave. It stays unanswered now and is asked again while the pointer stays, a bounded number of times.
 */
test.describe('[TC-PDFILE-068] a failed question is asked again, a bounded number of times', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('a path whose first question failed links once a later one is answered', async ({ page }) => {
		await open(page);
		await links(page, (l) => l.failNext(1));
		await print(page, ['see src/app.ts here'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 6, 0);
		await expect.poll(() => links(page, (l) => l.underlined()), { timeout: 3_000 }).toBe('src/app.ts');
		expect((await state(page)).requests).toEqual([['src/app.ts'], ['src/app.ts']]);
	});

	test('a host that keeps failing is asked three times, then left alone', async ({ page }) => {
		await open(page);
		await links(page, (l) => l.failNext(100));
		await print(page, ['see src/app.ts here'], { 'src/app.ts': 'proj/src/app.ts' });
		await hover(page, 6, 0);
		await expect.poll(async () => (await state(page)).requests.length, { timeout: 5_000 }).toBe(3);
		await page.waitForTimeout(2_500);
		expect((await state(page)).requests.length, 'no fourth question within the give-up time').toBe(3);
		expect(await links(page, (l) => l.underlined())).toBe('');
	});
});

/**
 * ⚠ THE ANSWERS A TERMINAL KEEPS ARE CAPPED. A pane left open on a busy program printed a new path every few seconds,
 * and every answer stayed in memory for the life of the pane. The oldest go first, so the first row's answers are asked
 * again once more than the cap were kept.
 */
test.describe('[TC-PDFILE-069] the answer cache keeps the newest 512', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	test('after more than 512 answers, the first row is asked again', async ({ page }) => {
		test.slow();
		await open(page);
		// Six words a row, each asked in three spellings (the word, its diff side, the path cut before the particle).
		const row = (index: number): string => Array.from({ length: 6 }, (_, word) => `a/${index.toString(36)}${word}.ts\uc5d0`).join(' ');
		const rows = Array.from({ length: 30 }, (_, index) => row(index));
		const answers = Object.fromEntries(rows.flatMap((one) => one.split(' ')).map((word) => [word, `proj/${word}`]));
		for (let first = 0; first < rows.length; first += 10) {
			await print(page, ['\x1b[2J\x1b[H' + rows.slice(first, first + 10).join('\r\n')], answers);
			for (let index = 0; index < 10; index += 1) {
				const before = (await state(page)).requests.length;
				await hover(page, 3, index);
				await expect.poll(async () => (await state(page)).requests.length).toBeGreaterThan(before);
			}
		}
		expect((await state(page)).requests.flat().length).toBe(30 * 18);
		await print(page, ['\x1b[2J\x1b[H' + rows[0]], answers);
		await links(page, (l) => l.reset());
		await hover(page, 3, 0);
		await expect.poll(async () => (await state(page)).requests.flat()).toContain(rows[0]?.split(' ')[0]);
	});
});
