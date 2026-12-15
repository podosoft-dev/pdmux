/**
 * The product's real terminal surface (`createXtermSurface`) with file links on and the host
 * stubbed: `answers` maps a printed path to the file the host would confirm. Everything a spec
 * needs to see is recorded — the questions asked, the files opened, the bytes the terminal sent
 * (mouse reports included) — so each behaviour is asserted by what happened, not by its absence.
 */
import '@xterm/xterm/css/xterm.css';
import { createXtermSurface } from '../../src/adapters/terminal-surface.js';
import type { FileLinkTarget } from '../../src/adapters/terminal-file-links.js';

const host = document.getElementById('term') as HTMLElement;
const answers: Record<string, string | { temp: string }> = {};
const requests: string[][] = [];
const opened: FileLinkTarget[] = [];
const sent: string[] = [];
let delay = 0;
/** How many of the next questions fail, as a busy host or a failed request does. */
let failing = 0;

const copied: string[] = [];
// Copy-on-select writes the selection here, which is how a spec reads what a gesture selected.
Object.defineProperty(navigator, 'clipboard', {
	configurable: true,
	value: { writeText: async (text: string): Promise<void> => void copied.push(text) },
});

const surface = await createXtermSurface(host);
const size = surface.fit();
surface.onData((data) => sent.push(data));
surface.setFileLinks?.({
	resolveFiles: async (paths) => {
		requests.push(paths);
		if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
		if (failing > 0) {
			failing -= 1;
			throw new Error('the host did not answer');
		}
		return paths.map((path) => answers[path] ?? null);
	},
	onOpenFile: (target) => opened.push(target),
});

/** Client coordinates of the middle of a cell (0-based column and screen row). */
function cell(col: number, row: number): { x: number; y: number } {
	const screen = host.querySelector('.xterm-screen') as HTMLElement;
	const box = screen.getBoundingClientRect();
	const width = box.width / size.cols;
	const height = box.height / size.rows;
	return { x: box.left + width * (col + 0.5), y: box.top + height * (row + 0.5) };
}

Object.assign(window, {
	links: {
		answers,
		requests,
		opened,
		sent,
		setDelay: (ms: number) => (delay = ms),
		failNext: (count: number) => (failing = count),
		write: (data: string): Promise<void> => new Promise((resolve) => {
			surface.write(data);
			// xterm parses on a timer; two frames is after the write has landed and been drawn.
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
		}),
		cols: size.cols,
		copied,
		cell,
		/** The text of every cell xterm is drawing underlined (a hovered link). */
		underlined: (): string =>
			[...host.querySelectorAll('.xterm-rows span')]
				// The DOM renderer draws a hovered link with an inline underline on its cells.
				.filter((span) => (span as HTMLElement).style.textDecoration.includes('underline'))
				.map((span) => span.textContent ?? '')
				.join(''),
		pointer: (): boolean => Boolean(host.querySelector('.xterm-cursor-pointer')),
		reset: (): void => {
			requests.length = 0;
			opened.length = 0;
			sent.length = 0;
			copied.length = 0;
		},
	},
});
document.body.dataset.ready = 'true';
