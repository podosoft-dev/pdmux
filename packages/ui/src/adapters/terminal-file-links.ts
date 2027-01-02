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
 * After a question that got no answer (a refused or failed request, a busy host), how long before
 * its paths are asked again; it doubles with each failure in a row. After `FILE_LINK_RETRIES`
 * failures a path is left alone for `FILE_LINK_GIVE_UP_MS`, so a host that keeps failing costs
 * one request per path per minute, not one per hover.
 */
export const FILE_LINK_RETRY_MS = 1_000;
export const FILE_LINK_RETRIES = 3;
export const FILE_LINK_GIVE_UP_MS = 60_000;
/** Answers kept per terminal; the oldest goes first. A screenful asks well under a hundred. */
export const FILE_LINK_CACHE_MAX = 512;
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
}

/**
 * One thing on a line the pointer can rest on: a printed path.
 *
 * ⚠ ONE ROW, ONE LINE. A path is read from the line the terminal holds (its own soft wrap joined
 * back), never from two lines put together: nothing in the buffer says a program's newline was a
 * wrap, and joining rows that were not one path opened the file another row printed.
 */
interface Entry {
	own: PathCandidate;
	range: IBufferRange;
	/** Where the word's path ends when text is glued to it: what a link made from the cut spelling covers. */
	cutRange?: IBufferRange;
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
): () => void {
	const cache = new Map<string, { file: FileLinkAnswer | null; at: number }>();
	const inflight = new Map<string, Promise<void>>();
	/** Paths whose last questions got no answer, and when they may be asked again. */
	const failures = new Map<string, { count: number; retryAt: number }>();
	const now = (): number => Date.now();

	/** Keep `map` at `FILE_LINK_CACHE_MAX` entries, the oldest written going first. */
	const keep = <V>(map: Map<string, V>, key: string, value: V): void => {
		map.delete(key);
		map.set(key, value);
		for (const oldest of map.keys()) {
			if (map.size <= FILE_LINK_CACHE_MAX) break;
			map.delete(oldest);
		}
	};

	const cached = (path: string): { file: FileLinkAnswer | null } | undefined => {
		const entry = cache.get(path);
		if (!entry) return undefined;
		if (now() - entry.at > (entry.file === null ? FILE_LINK_MISS_MS : FILE_LINK_CACHE_MS)) {
			cache.delete(path);
			return undefined;
		}
		return entry;
	};

	/** When a path that got no answer may be asked again; 0 when it may be asked now. */
	const retryAt = (path: string): number => {
		const failed = failures.get(path);
		return failed && failed.retryAt > now() ? failed.retryAt : 0;
	};

	/**
	 * Ask about every path not already known, on its way or waiting out a failure, in as few
	 * requests as possible.
	 *
	 * ⚠ A REQUEST THAT FAILED IS NOT AN ANSWER. Its paths stay unanswered (a word on them stays
	 * pending, not a link and not "no file") and are asked again after `FILE_LINK_RETRY_MS`,
	 * doubling, `FILE_LINK_RETRIES` times; then not for `FILE_LINK_GIVE_UP_MS`. Turning a failure
	 * into "no" for every path made a word decide what it opens from an answer nobody gave.
	 */
	const ask = (paths: string[]): Promise<void> => {
		const fresh = [...new Set(paths)].filter((path) => !cached(path) && !inflight.has(path) && retryAt(path) === 0);
		const batches: Promise<void>[] = [];
		for (let index = 0; index < fresh.length; index += RESOLVE_BATCH) {
			const batch = fresh.slice(index, index + RESOLVE_BATCH);
			const settled = options.resolveFiles(batch).then(
				(files) => {
					batch.forEach((path, position) => {
						failures.delete(path);
						keep(cache, path, { file: files[position] ?? null, at: now() });
					});
				},
				() => {
					for (const path of batch) {
						const count = (failures.get(path)?.count ?? 0) + 1;
						const wait = count >= FILE_LINK_RETRIES ? FILE_LINK_GIVE_UP_MS : FILE_LINK_RETRY_MS * 2 ** (count - 1);
						keep(failures, path, { count: count >= FILE_LINK_RETRIES ? 0 : count, retryAt: now() + wait });
					}
				},
			).finally(() => {
				for (const path of batch) inflight.delete(path);
			});
			for (const path of batch) inflight.set(path, settled);
			batches.push(settled);
		}
		const waiting = paths.map((path) => inflight.get(path)).filter((one): one is Promise<void> => one !== undefined);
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
		return { text, cells };
	};

	let hovered: Hovered | null = null;
	let restTimer: ReturnType<typeof setTimeout> | null = null;

	const stopResting = (): void => {
		if (restTimer !== null) clearTimeout(restTimer);
		restTimer = null;
	};

	/** The earliest time one of `paths` that got no answer may be asked again, or 0. */
	const nextRetry = (paths: string[]): number => {
		const times = paths.map(retryAt).filter((at) => at > 0);
		return times.length > 0 ? Math.min(...times) : 0;
	};

	/** What an entry opens once the host has answered. */
	const outcomeOf = (entry: Entry): Outcome | null | undefined => {
		const file = fileOf(entry.own);
		if (file === undefined) return undefined;
		if (file === null) return null;
		// ⚠ THE LINK IS THE PATH, NOT THE WORD, WHEN THE CUT SPELLING IS THE ONE THAT IS A FILE.
		// The whole word is asked first, so a cached "no" for it with a "file" for the cut is the cut.
		const byCut = Boolean(entry.cutRange && cached(entry.own.path)?.file === null);
		return { file, candidate: entry.own, range: byCut && entry.cutRange ? entry.cutRange : entry.range };
	};

	const spellingsOf = (entry: Entry): string[] => [entry.own.path, ...entry.own.alternates];

	/** The entries of a line: its candidates, each with the range of its whole word and of its cut path. */
	const entriesOf = (line: LogicalLine): Entry[] => {
		const entries: Entry[] = [];
		for (const candidate of findCandidates(line.text)) {
			const range = rangeOf(line, candidate);
			if (!range) continue;
			const cutRange = candidate.cut ? rangeOf(line, { ...candidate, end: candidate.cut.end }) : null;
			entries.push({ own: candidate, range, ...(cutRange ? { cutRange } : {}) });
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
	 * ⚠ A CUT LINK'S RANGE IS SET WHEN IT IS CONFIRMED, ON THE LINK XTERM ALREADY HOLDS. xterm reads
	 * `link.range` when it draws the underline, so the path without its glued text is underlined once
	 * the host says the cut spelling is the file.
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
					text: entry.own.path,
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
						// The rest timer is shared, so a sweep across many rows asks once, where it stops. A question
						// that got no answer is asked again while the pointer stays, as `ask` allows.
						const rest = (): void => {
							restTimer = null;
							const paths = entries.flatMap(spellingsOf);
							void ask(paths).then(() => {
								if (hovered?.range !== range) return;
								const outcome = outcomeOf(entry);
								if (outcome) return decorate(outcome);
								const again = outcome === undefined ? nextRetry(paths) : 0;
								if (again > 0 && restTimer === null) restTimer = setTimeout(rest, again - now());
							});
						};
						restTimer = setTimeout(rest, FILE_LINK_REST_MS);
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
		// glued text too.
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
 * An `http(s)` OSC 8 link: ask, then open it without an opener.
 *
 * Setting `linkHandler` (which `file:` links need, since xterm drops every non-http link
 * otherwise) replaces xterm's default for web links too, so its question is asked here
 * (`@xterm/xterm` 5.5.0, `OscLinkProvider.ts` `defaultActivate`).
 *
 * ⚠ THE ADDRESS IS IN THE CALL. xterm opens an empty window and sets the address on it afterwards.
 * The desktop app refuses every window a page asks for and hands the address it was asked for to
 * the browser: an empty one went nowhere, so the link asked and then did nothing.
 */
function openWebLink(uri: string): void {
	if (typeof window === 'undefined') return;
	const answer = window.confirm(`Do you want to navigate to ${uri}?\n\nWARNING: This link could potentially be dangerous`);
	if (answer) window.open(uri, '_blank', 'noopener');
}

