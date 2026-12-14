/**
 * File links in a terminal: a printed path the host confirms is a file becomes a link.
 *
 * ⚠ THE HOST DECIDES WHAT IS A FILE, NOT THIS CODE. Most paths a program prints are relative to
 * a working directory the browser has never seen, so `@pdmux/core`'s `findPathCandidates` only
 * proposes words and the consumer's `resolveFiles` asks the host about them. A candidate is
 * drawn as a link (underline, pointer) only once the host has answered with a file; until then
 * it is ordinary text, and a click on it does what a click on text always did.
 *
 * ⚠ XTERM DRAWS THE LINK; THIS CODE OWNS THE CLICK. Hover, underline and pointer cursor come
 * from xterm's own link provider API (`registerLinkProvider`, and `linkHandler` for OSC 8). Its
 * activation cannot meet the rules a terminal link needs here, so activation is ours:
 *
 *  - xterm activates on any mouseup over the link, so a drag that starts and ends on the same
 *    path, and the first click of a double click, would both open it. Here a press that moved
 *    is a selection, and a plain click waits out the double-click interval first.
 *  - with a program capturing the mouse (a coding agent's TUI, vim, tmux `mouse on`) xterm both
 *    activates the link AND reports the press and release to the program, which then acts on a
 *    click the person aimed at a link. Here a press on a confirmed link is taken before xterm
 *    sees it, so nothing is reported; if it turns into a drag, the press is handed back to xterm
 *    at the point it happened and the program receives the drag as before.
 *  - a tap never hovers, so xterm's hover-driven links do not exist on a phone at all.
 *
 * ⚠ READ THE MODE AT THE EVENT. Whether a program is capturing the mouse changes while the pane
 * runs; `mouseTrackingMode` is read inside the press, never remembered. See the rule on delegating
 * gestures in `terminal-surface.ts`: a second opinion about xterm's state is the bug.
 */
import type { IBufferRange, ILink, ILinkHandler, Terminal } from '@xterm/xterm';
import type { PathCandidate } from '@pdmux/core';

/**
 * What a host answers for a printed path: a home-relative file, or `{ temp }` for an absolute file
 * under the host's temporary folder (read as that, not as a home path), or `null`.
 *
 * ⚠ AN OBJECT AND NOT A BARE STRING, BECAUSE A STRING IS ALREADY "HOME-RELATIVE". A consumer that
 * answers only strings (an older one) keeps working: a temp path is simply not a link there.
 */
export type FileLinkAnswer = string | { temp: string };

export interface FileLinkTarget {
	/** Home-relative path, what the files routes accept; an absolute path when `temp` is true. */
	file: string;
	/** `file` is an absolute path under the host's temporary folder, to be read with `root=temp`. */
	temp?: true;
	line?: number;
	column?: number;
}

export interface FileLinkOptions {
	/** Ask the host about printed paths; the answer is the openable file or `null`, in order. */
	resolveFiles: (paths: string[]) => Promise<(FileLinkAnswer | null)[]>;
	onOpenFile: (target: FileLinkTarget) => void;
}

/** How long the pointer rests on a line before its paths are asked about. */
export const FILE_LINK_REST_MS = 120;
/** How long a confirmed file is trusted. */
export const FILE_LINK_CACHE_MS = 15_000;
/**
 * How long a miss is trusted. Shorter: a host that did not answer in time is reported as "no
 * file" for every path, and a file the program is about to write is a miss for a moment.
 */
export const FILE_LINK_MISS_MS = 3_000;
/**
 * How long a plain click waits for a second one before it opens.
 *
 * ⚠ A TRADE, AND THIS IS ITS PRICE: a double click slower than this opens the viewer instead of
 * only selecting the word. The browser does not say what the system's double-click interval is
 * (500 ms by default on Windows, often less on macOS), and waiting the full 500 ms made every link
 * feel slow. Ctrl+click (Cmd on a Mac) still opens at once, and a drag still only selects.
 */
export const FILE_LINK_DOUBLE_CLICK_MS = 300;
/** Pointer travel, in px, that turns a press into a drag. */
const DRAG_PX = 4;
/** A tap held longer than this is a long press, which keeps its own meaning. */
const TAP_MAX_MS = 500;
/** Mouse events a browser makes up after a tap arrive within this window; they are not clicks. */
const GHOST_MOUSE_MS = 800;
const RESOLVE_BATCH = 8;

type FindCandidates = (text: string) => PathCandidate[];

/**
 * What the link layer needs to recognise a path a program split over two rows. They live in
 * `@pdmux/core` next to `findPathCandidates` and are handed in the same way, so this file stays
 * free of a runtime import.
 */
export interface PathJoinFinders {
	fragmentAtEnd(row: string): { text: string; start: number } | null;
	continuationOf(row: string): { text: string; start: number } | null;
	findJoined(fragment: string, next: string): PathCandidate | null;
}

/** What the pointer is over: something that can say which file it opens. */
interface Hovered {
	range: IBufferRange;
	/** False while the host has not confirmed it: then it is text, and a click is a click on text. */
	armed: boolean;
	open(): Promise<FileLinkTarget | null>;
}

interface Cell {
	row: number;
	x: number;
	width: number;
}

interface LogicalLine {
	text: string;
	/** One entry per UTF-16 code unit of `text`. */
	cells: Cell[];
	/** The first and last buffer row of the line. */
	top: number;
	bottom: number;
}

/**
 * One thing on a line the pointer can rest on: a printed path, and, when a program split a path
 * over two rows, the join of this row's half with the other row's.
 */
interface Entry {
	/** The word as printed on this row; `null` when only the join is a candidate (a path that ends in `/`). */
	own: PathCandidate | null;
	range: IBufferRange;
	/** Where the word's path ends when text is glued to it: what a link made from the cut spelling covers. */
	cutRange?: IBufferRange;
	join: { candidate: PathCandidate; range: IBufferRange } | null;
}

/** What an entry opens: the file, the candidate it came from and the range that is the link. */
interface Outcome {
	file: FileLinkAnswer;
	candidate: PathCandidate;
	range: IBufferRange;
}

function rangeOf(line: LogicalLine, candidate: PathCandidate): IBufferRange | null {
	const first = line.cells[candidate.start];
	const last = line.cells[candidate.end - 1];
	if (!first || !last) return null;
	// xterm's link ranges are 1-based and inclusive; a wide glyph's link ends on its second cell.
	return { start: { x: first.x + 1, y: first.row + 1 }, end: { x: last.x + last.width, y: last.row + 1 } };
}

function inRange(range: IBufferRange, x: number, y: number): boolean {
	const at = (point: { x: number; y: number }): number => point.y * 100_000 + point.x;
	const here = at({ x, y });
	return at(range.start) <= here && here <= at(range.end);
}

export function installFileLinks(
	term: Terminal,
	host: HTMLElement,
	options: FileLinkOptions,
	findCandidates: FindCandidates,
	mac: boolean,
	joins?: PathJoinFinders,
): () => void {
	const cache = new Map<string, { file: FileLinkAnswer | null; at: number }>();
	const inflight = new Map<string, Promise<FileLinkAnswer | null>>();
	const now = (): number => Date.now();

	const cached = (path: string): { file: FileLinkAnswer | null } | undefined => {
		const entry = cache.get(path);
		if (!entry) return undefined;
		if (now() - entry.at > (entry.file === null ? FILE_LINK_MISS_MS : FILE_LINK_CACHE_MS)) {
			cache.delete(path);
			return undefined;
		}
		return entry;
	};

	/** Ask about every path not already known or on its way, in as few requests as possible. */
	const ask = (paths: string[]): Promise<void> => {
		const fresh = [...new Set(paths)].filter((path) => !cached(path) && !inflight.has(path));
		const batches: Promise<void>[] = [];
		for (let index = 0; index < fresh.length; index += RESOLVE_BATCH) {
			const batch = fresh.slice(index, index + RESOLVE_BATCH);
			const answer = options.resolveFiles(batch).then(
				(files) => files,
				(): (FileLinkAnswer | null)[] => batch.map(() => null),
			);
			batch.forEach((path, position) => {
				const one = answer.then((files) => {
					const file = files[position] ?? null;
					cache.set(path, { file, at: now() });
					inflight.delete(path);
					return file;
				});
				inflight.set(path, one);
			});
			batches.push(answer.then(() => undefined));
		}
		const waiting = paths.map((path) => inflight.get(path)).filter((one): one is Promise<FileLinkAnswer | null> => one !== undefined);
		return Promise.all([...batches, ...waiting]).then(() => undefined);
	};

	/** The file a candidate opens, if every one of its spellings has an answer. */
	const fileOf = (candidate: PathCandidate): FileLinkAnswer | null | undefined => {
		let pending = false;
		for (const path of [candidate.path, ...candidate.alternates]) {
			const entry = cached(path);
			if (entry === undefined) pending = true;
			else if (entry.file !== null) return entry.file;
		}
		return pending ? undefined : null;
	};

	const answerTarget = (answer: FileLinkAnswer): FileLinkTarget =>
		typeof answer === 'string' ? { file: answer } : { file: answer.temp, temp: true };

	const targetOf = (candidate: PathCandidate, answer: FileLinkAnswer): FileLinkTarget => ({
		...answerTarget(answer),
		...(candidate.line !== undefined ? { line: candidate.line } : {}),
		...(candidate.column !== undefined ? { column: candidate.column } : {}),
	});

	/** The line a buffer row belongs to, with the rows a wrap split it into joined back. */
	const lineAt = (row: number): LogicalLine => {
		const buffer = term.buffer.active;
		let top = row;
		while (top > 0 && buffer.getLine(top)?.isWrapped) top -= 1;
		let bottom = row;
		while (buffer.getLine(bottom + 1)?.isWrapped) bottom += 1;
		const cells: Cell[] = [];
		let text = '';
		const nullCell = buffer.getNullCell();
		for (let y = top; y <= bottom; y += 1) {
			const line = buffer.getLine(y);
			if (!line) continue;
			for (let x = 0; x < line.length; x += 1) {
				const cell = line.getCell(x, nullCell);
				if (!cell) continue;
				const width = cell.getWidth();
				// The trailing half of a wide glyph: its character belongs to the cell before.
				if (width === 0) continue;
				const chars = cell.getChars() || ' ';
				for (let unit = 0; unit < chars.length; unit += 1) cells.push({ row: y, x, width });
				text += chars;
			}
		}
		return { text, cells, top, bottom };
	};

	let hovered: Hovered | null = null;
	let restTimer: ReturnType<typeof setTimeout> | null = null;

	const stopResting = (): void => {
		if (restTimer !== null) clearTimeout(restTimer);
		restTimer = null;
	};

	/** What an entry opens once the host has answered: the join if it is a file, else the word itself. */
	const outcomeOf = (entry: Entry): Outcome | null | undefined => {
		let pending = false;
		if (entry.join) {
			const file = fileOf(entry.join.candidate);
			if (file) return { file, candidate: entry.join.candidate, range: entry.join.range };
			if (file === undefined) pending = true;
		}
		if (entry.own) {
			const file = fileOf(entry.own);
			// ⚠ THE LINK IS THE PATH, NOT THE WORD, WHEN THE CUT SPELLING IS THE ONE THAT IS A FILE.
			// The whole word is asked first, so a cached "no" for it with a "file" for the cut is the cut.
			const byCut = Boolean(file && entry.cutRange && cached(entry.own.path)?.file === null);
			if (file) return { file, candidate: entry.own, range: byCut && entry.cutRange ? entry.cutRange : entry.range };
			if (file === undefined) pending = true;
		}
		return pending ? undefined : null;
	};

	const spellingsOf = (entry: Entry): string[] => [
		...(entry.own ? [entry.own.path, ...entry.own.alternates] : []),
		...(entry.join ? [entry.join.candidate.path, ...entry.join.candidate.alternates] : []),
	];

	const cellRange = (first: Cell | undefined, last: Cell | undefined): IBufferRange | null =>
		first && last ? { start: { x: first.x + 1, y: first.row + 1 }, end: { x: last.x + last.width, y: last.row + 1 } } : null;

	/**
	 * The two halves of a path a program split over two rows, as the entry each half is on THIS line.
	 *
	 * ⚠ A JOIN IS ASKED ABOUT IN ADDITION, NEVER INSTEAD. Both halves stay what they were (a word that
	 * is a file by itself still links), and the joined path is one more spelling on each half. Only a
	 * first half that ends at its row's last non-blank cell is a candidate for it, and only a join that
	 * reads as a file the tables know (`findJoinedPathCandidate`), so ordinary wrapped prose adds no
	 * questions. The link is the two halves' own range until the host confirms the join; then it
	 * becomes the range from the first half to the end of the second, so hovering either underlines
	 * both and a click on either opens the file once.
	 */
	const joinsOf = (line: LogicalLine): { start: number; end: number; join: NonNullable<Entry['join']> }[] => {
		if (!joins) return [];
		const buffer = term.buffer.active;
		const found: { start: number; end: number; join: NonNullable<Entry['join']> }[] = [];
		const lastCell = (row: LogicalLine, index: number): Cell | undefined => row.cells[index];
		const tail = joins.fragmentAtEnd(line.text);
		if (tail && buffer.getLine(line.bottom + 1)) {
			const next = lineAt(line.bottom + 1);
			const cont = joins.continuationOf(next.text);
			const endCell = lastCell(line, tail.start + tail.text.length - 1);
			if (cont && endCell?.row === line.bottom && next.cells[cont.start]?.row === next.top) {
				const candidate = joins.findJoined(tail.text, cont.text);
				const cells = [...line.cells.slice(tail.start, tail.start + tail.text.length), ...next.cells.slice(cont.start, cont.start + cont.text.length)];
				const range = candidate ? cellRange(cells[0], cells[candidate.end - 1]) : null;
				if (candidate && range) found.push({ start: tail.start, end: tail.start + tail.text.length, join: { candidate, range } });
			}
		}
		const head = line.top > 0 ? joins.continuationOf(line.text) : null;
		if (head && line.cells[head.start]?.row === line.top) {
			const before = lineAt(line.top - 1);
			const frag = joins.fragmentAtEnd(before.text);
			const fragEnd = frag ? lastCell(before, frag.start + frag.text.length - 1) : undefined;
			if (frag && fragEnd?.row === before.bottom) {
				const candidate = joins.findJoined(frag.text, head.text);
				const cells = [...before.cells.slice(frag.start, frag.start + frag.text.length), ...line.cells.slice(head.start, head.start + head.text.length)];
				const range = candidate ? cellRange(cells[0], cells[candidate.end - 1]) : null;
				if (candidate && range) found.push({ start: head.start, end: head.start + head.text.length, join: { candidate, range } });
			}
		}
		return found;
	};

	/** The entries of a line: its candidates, each with the join it is half of, and the halves that are only a join. */
	const entriesOf = (line: LogicalLine): Entry[] => {
		const entries: Entry[] = [];
		for (const candidate of findCandidates(line.text)) {
			const range = rangeOf(line, candidate);
			if (!range) continue;
			const cutRange = candidate.cut ? rangeOf(line, { ...candidate, end: candidate.cut.end }) : null;
			entries.push({ own: candidate, range, ...(cutRange ? { cutRange } : {}), join: null });
		}
		for (const half of joinsOf(line)) {
			const own = entries.find((entry) => entry.own?.start === half.start);
			if (own) {
				own.join = half.join;
				continue;
			}
			const range = cellRange(line.cells[half.start], line.cells[half.end - 1]);
			// A half that overlaps a candidate of its own is left to that candidate: xterm keeps only the first of two links that share a cell.
			if (range && !entries.some((entry) => entry.own && entry.own.start < half.end && entry.own.end > half.start)) {
				entries.push({ own: null, range, join: half.join });
			}
		}
		return entries;
	};

	/**
	 * ⚠ EVERY CANDIDATE IS HANDED TO XTERM AT ONCE, UNDECORATED, AND DECORATED WHEN CONFIRMED.
	 *
	 * xterm asks a provider once per line and then judges every later move on that line against
	 * the answer. An answer that arrives later is judged against the cell the pointer ENTERED the
	 * line on, so a link confirmed while the pointer rested on it would stay plain until the
	 * pointer moved again. Answering at once with every candidate and turning the underline on
	 * when the host confirms is xterm's documented way to change a link after it was provided.
	 *
	 * ⚠ A JOIN'S RANGE IS SET WHEN IT IS CONFIRMED, ON THE LINK XTERM ALREADY HOLDS. xterm reads
	 * `link.range` when it draws the underline, and keeps only the first of two links that share a
	 * cell, so the halves are offered apart and the longer range is taken only once it is known.
	 */
	const provider = term.registerLinkProvider({
		provideLinks(bufferLineNumber, callback): void {
			const line = lineAt(bufferLineNumber - 1);
			const entries = entriesOf(line);
			const links: ILink[] = [];
			for (const entry of entries) {
				const range = entry.range;
				const link: ILink = {
					range,
					text: entry.own?.path ?? entry.join?.candidate.path ?? '',
					decorations: { underline: false, pointerCursor: false },
					activate: () => undefined,
					hover: () => {
						const decorate = (outcome: Outcome): void => {
							if (hovered?.range !== range) return;
							link.range = outcome.range;
							link.decorations = link.decorations ?? { underline: false, pointerCursor: false };
							link.decorations.pointerCursor = true;
							link.decorations.underline = true;
							hovered = { range, armed: true, open: () => Promise.resolve(targetOf(outcome.candidate, outcome.file)) };
						};
						hovered = { range, armed: false, open: () => Promise.resolve(null) };
						const known = outcomeOf(entry);
						stopResting();
						if (known !== undefined) {
							// xterm installs its decoration setters after this callback returns.
							if (known !== null) queueMicrotask(() => decorate(known));
							return;
						}
						// The rest timer is shared, so a sweep across many rows asks once, where it stops.
						restTimer = setTimeout(() => {
							restTimer = null;
							void ask(entries.flatMap(spellingsOf)).then(() => {
								const outcome = outcomeOf(entry);
								if (outcome) decorate(outcome);
							});
						}, FILE_LINK_REST_MS);
					},
					leave: () => {
						if (hovered?.range === range) hovered = null;
						stopResting();
						// ⚠ THE RANGE STAYS WHAT THE HOST CONFIRMED. Giving the whole word back here let xterm, which
						// looks the line's answers up again at once, take the glued text as the link for one move.
					},
				};
				links.push(link);
			}
			callback(links.length > 0 ? links : undefined);
		},
	});

	// --- OSC 8: a program that marks its own links -----------------------------------------
	const previousHandler = term.options.linkHandler;
	const linkHandler: ILinkHandler = {
		allowNonHttpProtocols: true,
		activate: (event, text) => {
			// A `file:` link is opened by the click handling below, like a printed path.
			if (fileUrlPath(text) !== null) return;
			if (/^https?:/iu.test(text)) openWebLink(text);
		},
		hover: (_event, text, range) => {
			const path = fileUrlPath(text);
			if (path === null) return;
			hovered = {
				range,
				armed: true,
				open: async () => {
					await ask([path]);
					const file = cached(path)?.file ?? null;
					return file ? answerTarget(file) : null;
				},
			};
		},
		leave: (_event, _text, range) => {
			if (hovered?.range === range) hovered = null;
		},
	};
	term.options.linkHandler = linkHandler;

	// --- the click ---------------------------------------------------------------------------
	let press: {
		target: Hovered;
		x: number;
		y: number;
		swallowed: boolean;
		init: MouseEventInit;
		moved: boolean;
	} | null = null;
	let pending: ReturnType<typeof setTimeout> | null = null;
	let replaying = false;
	let lastTap = -Infinity;
	const doc = host.ownerDocument;

	const open = (target: Hovered): void => {
		void target.open().then((resolved) => {
			if (resolved) options.onOpenFile(resolved);
		});
	};

	const cancelPending = (): void => {
		if (pending !== null) clearTimeout(pending);
		pending = null;
	};

	const endPress = (): void => {
		doc.removeEventListener('mousemove', onMove, true);
		doc.removeEventListener('mouseup', onUp, true);
		press = null;
	};

	function onDown(event: MouseEvent): void {
		if (replaying || event.button !== 0) return;
		if (performance.now() - lastTap < GHOST_MOUSE_MS) return;
		// The second press of a double click: it selects a word, as it always did, and nothing opens.
		if (pending !== null) {
			cancelPending();
			return;
		}
		const target = hovered;
		if (!target?.armed) return;
		// Shift (Option on a Mac) forces a selection or extends one; that is not a click on a link.
		if (event.shiftKey || event.altKey) return;
		const capturing = term.modes.mouseTrackingMode !== 'none';
		press = {
			target,
			x: event.clientX,
			y: event.clientY,
			swallowed: capturing,
			init: {
				bubbles: true,
				cancelable: true,
				composed: true,
				view: event.view,
				button: event.button,
				buttons: event.buttons,
				clientX: event.clientX,
				clientY: event.clientY,
				screenX: event.screenX,
				screenY: event.screenY,
				detail: event.detail,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
			},
			moved: false,
		};
		if (capturing) {
			// The program asked for clicks, but this one was aimed at a link: it never sees it.
			event.preventDefault();
			event.stopPropagation();
			term.focus();
		}
		doc.addEventListener('mousemove', onMove, true);
		doc.addEventListener('mouseup', onUp, true);
	}

	function onMove(event: MouseEvent): void {
		if (!press || press.moved) return;
		if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_PX) return;
		press.moved = true;
		if (!press.swallowed) return;
		// A drag that began on a link still belongs to the program: give xterm the press it missed.
		// ⚠ ON THE SCREEN ELEMENT, NOT THE PRESSED ONE. The renderer redraws the hovered row, so the
		// span the press landed on is usually detached by now, and an event dispatched on a detached
		// node reaches nobody. The coordinates say which cell it was.
		press.swallowed = false;
		const screen = term.element?.querySelector('.xterm-screen') ?? term.element;
		if (!screen) return;
		replaying = true;
		try {
			screen.dispatchEvent(new MouseEvent('mousedown', press.init));
		} finally {
			replaying = false;
		}
	}

	function onUp(event: MouseEvent): void {
		const done = press;
		endPress();
		if (!done || done.moved || event.button !== 0) return;
		if (done.swallowed) {
			event.preventDefault();
			event.stopPropagation();
		} else if (term.hasSelection()) {
			return;
		}
		if (mac ? event.metaKey : event.ctrlKey) {
			open(done.target);
			return;
		}
		const target = done.target;
		pending = setTimeout(() => {
			pending = null;
			open(target);
		}, FILE_LINK_DOUBLE_CLICK_MS);
	}

	host.addEventListener('mousedown', onDown, true);

	// --- the tap -----------------------------------------------------------------------------
	/**
	 * A tap is answered without the rest delay and without holding anything back: the tap's own
	 * effects (focus, the keyboard) go ahead untouched while the host is asked, and the viewer
	 * opens when the answer comes. A drag or a long press is not a tap and keeps its meaning.
	 */
	let touch: { x: number; y: number; at: number } | null = null;
	const onTouchStart = (event: TouchEvent): void => {
		const one = event.touches.length === 1 ? event.touches[0] : undefined;
		touch = one ? { x: one.clientX, y: one.clientY, at: event.timeStamp } : null;
	};
	const onTouchMove = (event: TouchEvent): void => {
		const one = event.touches[0];
		if (!touch || !one) return;
		if (Math.hypot(one.clientX - touch.x, one.clientY - touch.y) >= 8) touch = null;
	};
	const onTouchEnd = (event: TouchEvent): void => {
		const start = touch;
		touch = null;
		if (!start || event.timeStamp - start.at > TAP_MAX_MS) return;
		lastTap = performance.now();
		const cell = cellAt(start.x, start.y);
		if (!cell) return;
		// The same entries a hover is offered, so a tap opens what a click opens: a path cut from
		// glued text, and a path a program split over two rows.
		const entries = entriesOf(lineAt(cell.row));
		const entry = entries.find((one) => inRange(one.range, cell.x + 1, cell.row + 1));
		if (!entry) return;
		void ask(spellingsOf(entry)).then(() => {
			const outcome = outcomeOf(entry);
			if (outcome) options.onOpenFile(targetOf(outcome.candidate, outcome.file));
		});
	};
	host.addEventListener('touchstart', onTouchStart, { passive: true });
	host.addEventListener('touchmove', onTouchMove, { passive: true });
	host.addEventListener('touchend', onTouchEnd, { passive: true });

	/** The buffer cell under a point, from the box xterm draws its rows in. */
	function cellAt(clientX: number, clientY: number): { x: number; row: number } | null {
		const screen = term.element?.querySelector('.xterm-screen');
		if (!screen) return null;
		const box = screen.getBoundingClientRect();
		if (box.width <= 0 || box.height <= 0) return null;
		const x = Math.floor(((clientX - box.left) / box.width) * term.cols);
		const y = Math.floor(((clientY - box.top) / box.height) * term.rows);
		if (x < 0 || y < 0 || x >= term.cols || y >= term.rows) return null;
		return { x, row: y + term.buffer.active.viewportY };
	}

	return (): void => {
		stopResting();
		cancelPending();
		endPress();
		provider.dispose();
		term.options.linkHandler = previousHandler ?? null;
		host.removeEventListener('mousedown', onDown, true);
		host.removeEventListener('touchstart', onTouchStart);
		host.removeEventListener('touchmove', onTouchMove);
		host.removeEventListener('touchend', onTouchEnd);
		hovered = null;
	};
}

/** The path a `file:` URL names, or `null` for any other link. */
export function fileUrlPath(url: string): string | null {
	if (!/^file:/iu.test(url)) return null;
	try {
		const path = decodeURIComponent(new URL(url).pathname);
		return path || null;
	} catch {
		return null;
	}
}

/**
 * An `http(s)` OSC 8 link, opened the way xterm opens one when no handler is set.
 *
 * ⚠ THIS IS XTERM'S DEFAULT, COPIED, NOT A NEW BEHAVIOUR. Setting `linkHandler` (which `file:`
 * links need, since xterm drops every non-http link otherwise) replaces xterm's default for
 * web links too, and a web link must keep working the way it did: ask, then open without an
 * opener (`@xterm/xterm` 5.5.0, `OscLinkProvider.ts` `defaultActivate`).
 */
function openWebLink(uri: string): void {
	if (typeof window === 'undefined') return;
	const answer = window.confirm(`Do you want to navigate to ${uri}?\n\nWARNING: This link could potentially be dangerous`);
	if (!answer) return;
	const opened = window.open();
	if (!opened) return;
	try {
		opened.opener = null;
	} catch {
		// Electron can throw here; the link still opens.
	}
	opened.location.href = uri;
}

