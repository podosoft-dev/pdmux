/**
 * A terminal adapter that plays the host's side of "one size per session" (2026-12-14) for the
 * geometry harnesses. `other` is a 180x48 session another screen owns; `owner` says this pane owns
 * it; `same` mirrors this pane's own box; `unknown` never says (an older agent). Every `resize` and
 * `take` that would reach the host is recorded in `sent`, in order.
 */
import type { TerminalAdapter, TerminalConnection, TerminalOpenTarget, TerminalSize } from '../../src/adapters/terminal-adapter.js';

export type SizeMode = 'other' | 'owner' | 'same' | 'unknown';
export type SentFrame = { type: 'resize' | 'take'; slotId: string; cols?: number; rows?: number };

export function sizingAdapter(inner: TerminalAdapter, mode: SizeMode, sent: SentFrame[]): TerminalAdapter {
	return {
		open: async (target: TerminalOpenTarget): Promise<TerminalConnection> => {
			const opened = await inner.open(target);
			const listeners = new Set<(size: TerminalSize | null) => void>();
			let box = { cols: target.cols, rows: target.rows };
			const current = (): TerminalSize | null => {
				if (mode === 'other') return { cols: 180, rows: 48, owner: false };
				if (mode === 'owner') return { ...box, owner: true };
				if (mode === 'same') return { ...box, owner: false };
				return null;
			};
			return {
				...opened,
				// Like the app's relay: an unchanged box sends nothing.
				resize: (cols: number, rows: number) => {
					if (cols === box.cols && rows === box.rows) return;
					sent.push({ type: 'resize', slotId: target.slotId, cols, rows });
					box = { cols, rows };
					opened.resize(cols, rows);
					for (const listener of listeners) listener(current());
				},
				take: () => {
					sent.push({ type: 'take', slotId: target.slotId });
				},
				onSize: (listener: (size: TerminalSize | null) => void) => {
					listeners.add(listener);
					listener(current());
					return () => listeners.delete(listener);
				},
			};
		},
	};
}
