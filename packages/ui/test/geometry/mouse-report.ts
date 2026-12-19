/**
 * The product's real terminal surface, wider than the older mouse encoding can say. Whatever a
 * click makes it send is recorded, as text and as mouse reports apart.
 */
import '@xterm/xterm/css/xterm.css';
import { createXtermSurface } from '../../src/adapters/terminal-surface.js';

const host = document.getElementById('term') as HTMLElement;
const surface = await createXtermSurface(host);
const size = surface.fit();
const text: string[] = [];
const reports: unknown[] = [];
surface.onData((data) => text.push(data));
surface.onMouse?.((report) => reports.push(report));

Object.assign(window, {
	mouse: {
		cols: size.cols,
		text,
		reports,
		write: (data: string): Promise<void> => new Promise((resolve) => {
			surface.write(data);
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
		}),
		/** The middle of a cell, counted from 1 as a report counts. */
		cell: (col: number, row: number): { x: number; y: number } => {
			const box = (host.querySelector('.xterm-screen') as HTMLElement).getBoundingClientRect();
			return { x: box.left + (box.width / size.cols) * (col - 0.5), y: box.top + (box.height / size.rows) * (row - 0.5) };
		},
	},
});
document.body.dataset.ready = 'true';
