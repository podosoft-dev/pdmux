/**
 * Which words in a line of terminal output might be files.
 *
 * ⚠ A CANDIDATE IS A QUESTION, NOT A LINK. Nothing here can know whether `src/app.ts` exists:
 * most paths a program prints are relative to a working directory the browser has never seen.
 * The host answers (`GET /hosts/:id/files/resolve`), and only what it confirms is drawn as a
 * link. So this errs towards asking about a few words too many — the host's "no" costs one
 * cached entry — and away from noise that would turn every line into a request: version
 * numbers, dates, fractions, URLs and addresses are not files and are never asked about.
 *
 * Pure: the terminal surface calls it for the line under the pointer, and the table in
 * `test/path-candidates.test.ts` is the specification.
 */
import { knownFileType, previewableAs } from './file-kind.js';

export interface PathCandidate {
	/** UTF-16 index of the first character of the path. */
	start: number;
	/** UTF-16 index just past the path and its attached suffix (`:12:5`, `#L12`, `(12,5)`). */
	end: number;
	/** The path as printed, without its suffix or surrounding punctuation. */
	path: string;
	/** Other spellings to ask about: `x` for a diff's `a/x`, the decoded path of a `file://` URL. */
	alternates: string[];
	/**
	 * The path cut where text glued to it starts, when there is one: the spelling that is also asked
	 * about (it is in `alternates`) and the UTF-16 index just past it, so a link made from it covers
	 * only the path.
	 */
	cut?: { path: string; end: number };
	line?: number;
	column?: number;
}

/** At most this many candidates per line of text — a screen of `ls` output is not a request each. */
export const PATH_CANDIDATES_PER_LINE = 8;
/** A line longer than this is a blob (minified code, base64), not something a person reads. */
export const PATH_CANDIDATE_LINE_MAX = 2000;

/**
 * Names with no extension the tables can read that are still files people open.
 *
 * `file-kind.ts` keeps its own list short on purpose (it colours a listing); this one only
 * decides whether a bare word in a sentence is worth asking about.
 */
const BARE_NAMES: ReadonlySet<string> = new Set([
	'makefile',
	'dockerfile',
	'containerfile',
	'license',
	'readme',
	'changelog',
	'gemfile',
	'rakefile',
	'procfile',
	'vagrantfile',
	'jenkinsfile',
	'justfile',
	'caddyfile',
	'go.mod',
	'go.sum',
	'.gitignore',
	'.dockerignore',
	'.env',
	'.bashrc',
	'.zshrc',
	'.profile',
	'.editorconfig',
]);

/**
 * A run of characters that can be part of a path.
 *
 * Quotes, backticks, brackets, parentheses, commas, semicolons, `=` and `|` end a word: they are
 * what output wraps a path in (`"x.py", line 3`, `at f (x.ts:1:2)`, `--file=x`), far more often
 * than they are part of one.
 */
const WORD = /[^\s"'`<>|()[\]{},;=]+/gu;
/** Punctuation that ends a sentence rather than a path. */
const TRAILING = /[.,;:)]+$/u;
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//iu;
/** Only digits and separators: `1.2.3`, `2026/12/13`, `1/2`, `12:30:05`, `v1.2.3`. */
const NUMERIC = /^v?[\d./\\:-]+$/iu;
/** `#L12`, `#L12-L20`, `#L12C5` (GitHub's forms). */
const HASH_LINE = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/u;
/** `:12`, `:12:5`, `:12-20`. */
const COLON_LINE = /:(\d+)(?::(\d+)|-(\d+))?$/u;
/** `(12,5)` and `(12)` directly after the path — the compiler form. */
const PAREN_LINE = /^\((\d+)(?:,\s?(\d+))?\)/u;
/** `", line 12` — the Python traceback form, after the closing quote. */
const PROSE_LINE = /^["']?,\s?line\s(\d+)/u;

export function findPathCandidates(text: string): PathCandidate[] {
	const out: PathCandidate[] = [];
	if (text.length > PATH_CANDIDATE_LINE_MAX) return out;
	for (const match of text.matchAll(WORD)) {
		if (out.length >= PATH_CANDIDATES_PER_LINE) break;
		const candidate = readWord(text, match[0], match.index ?? 0);
		if (candidate) out.push(candidate);
	}
	return out;
}

function readWord(text: string, raw: string, at: number): PathCandidate | null {
	let word = raw.replace(TRAILING, '');
	if (!word) return null;

	let line: number | undefined;
	let column: number | undefined;
	const hash = HASH_LINE.exec(word);
	const colon = hash ? null : COLON_LINE.exec(word);
	const suffix = hash ?? colon;
	if (suffix) {
		line = Number(suffix[1]);
		if (suffix[2]) column = Number(suffix[2]);
		word = word.slice(0, suffix.index);
	}
	// After a `:12` suffix comes off, a trailing colon is still punctuation (`x.ts:12:` was `x.ts`).
	word = word.replace(TRAILING, '');
	const pathEnd = at + word.length;
	let end = suffix ? at + word.length + suffix[0].length : pathEnd;

	const rest = text.slice(at + raw.replace(TRAILING, '').length);
	if (line === undefined) {
		const paren = PAREN_LINE.exec(text.slice(pathEnd));
		if (paren) {
			line = Number(paren[1]);
			if (paren[2]) column = Number(paren[2]);
			end = pathEnd + paren[0].length;
		} else {
			const prose = PROSE_LINE.exec(rest);
			if (prose) line = Number(prose[1]);
		}
	}

	const read = pathOf(word);
	if (!read) return null;
	const glued = line === undefined ? gluedTail(raw) : null;
	if (glued) {
		read.alternates.push(glued.path);
		line = glued.line;
		column = glued.column;
	}
	return {
		start: at,
		end,
		path: read.path,
		alternates: read.alternates,
		...(glued ? { cut: { path: glued.path, end: at + glued.length } } : {}),
		...(line !== undefined && line > 0 ? { line } : {}),
		...(column !== undefined && column > 0 ? { column } : {}),
	};
}

/** The end of a file name: a dot and a short extension, as a name read up to a glued letter ends. */
const ENDS_IN_EXTENSION = /\.[A-Za-z0-9]{1,12}$/u;
const NON_ASCII = /[^\u0000-\u007f]/u;

/**
 * The path cut where text glued to it starts.
 *
 * ⚠ TEXT STUCK TO A PATH IS NOT PART OF IT, BUT MAY BE. A sentence that goes on right after a path
 * (`/x/notes.md` and a particle, `/x/notes.md:14-17` and a particle) has no space for the word pattern to stop at, so the
 * Korean particle becomes part of the file name and the host is asked about a file that does not
 * exist. A name with a non-ASCII letter in it is a real name too (a Korean folder and file name), so the whole
 * word stays the candidate and this is ONE MORE spelling to ask about; the host says which is real.
 * It is offered only when the ASCII part before the first non-ASCII character already ends like a
 * file: an extension, or an extension and a `:line` suffix. That keeps a Korean `.md` name (cut
 * before a name with no extension yet) from adding a question.
 */
function gluedTail(raw: string): { path: string; length: number; line?: number; column?: number } | null {
	const cutAt = raw.search(NON_ASCII);
	if (cutAt <= 0) return null;
	const head = raw.slice(0, cutAt);
	const suffix = HASH_LINE.exec(head) ?? COLON_LINE.exec(head);
	const body = suffix ? head.slice(0, suffix.index) : head;
	if (!ENDS_IN_EXTENSION.test(body)) return null;
	const cut = pathOf(body.replace(TRAILING, ''));
	if (!cut || cut.path === raw) return null;
	return {
		path: cut.path,
		length: head.length,
		...(suffix?.[1] ? { line: Number(suffix[1]) } : {}),
		...(suffix?.[2] ? { column: Number(suffix[2]) } : {}),
	};
}

function pathOf(word: string): { path: string; alternates: string[] } | null {
	if (word.startsWith('-')) return null;
	if (NUMERIC.test(word)) return null;
	const scheme = SCHEME.exec(word);
	if (scheme) {
		if (scheme[1]?.toLowerCase() !== 'file') return null;
		const decoded = decodeFileUrl(word);
		return decoded && isFileName(decoded) ? { path: word, alternates: [decoded] } : null;
	}
	if (isAddress(word)) return null;
	if (!isFileName(word)) return null;
	const alternates: string[] = [];
	// A diff names both sides with a one-letter prefix that is not a directory on disk.
	const diffSide = /^[ab]\/(.+)$/u.exec(word);
	if (diffSide?.[1]) alternates.push(diffSide[1]);
	return { path: word, alternates };
}

/** Does this word look like a file — and one the explorer could show? */
function isFileName(path: string): boolean {
	const separated = /[/\\]/u.test(path);
	const name = path.split(/[/\\]/u).pop() ?? '';
	if (!name || name === '.' || name === '..' || /^\.+$/u.test(name)) return false;
	// A name needs a letter somewhere: `__/..`, `***` and box drawing are not files.
	if (!/\p{L}/u.test(name)) return false;
	if (previewableAs(name) === null) return false;
	return separated || knownFileType(name) || BARE_NAMES.has(name.toLowerCase());
}

/**
 * An e-mail address or an `scp`-style remote (`git@github.com:x/y`), which is a place on
 * another machine. A scoped package directory (`node_modules/@types/x`) has its `@` after a
 * separator, so it is still a path.
 */
function isAddress(word: string): boolean {
	const at = word.indexOf('@');
	if (at <= 0) return false;
	const before = word.slice(0, at);
	return !/[/\\]/u.test(before) && /\./u.test(word.slice(at + 1));
}

function decodeFileUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		const path = decodeURIComponent(parsed.pathname);
		return path.length > 0 ? path : null;
	} catch {
		return null;
	}
}

/** A fragment that starts like a path (`/`, `~/`, `./`, `../`) or has a directory in it. */
const FRAGMENT_START = /^(?:\/|~\/|\.{1,2}\/)/u;
/** The last word of a row, cut at the same characters a word ends at. */
const LAST_WORD = /[^\s"'`<>|()[\]{},;=]+$/u;
/** One mark that draws a margin on the next row: a box-drawing bar or a pipe. */
const GUTTER = /^[\u2500-\u257f|]\s*/u;

/** The last word of `row` when it looks like the front of a path, else `null`. */
export function pathFragmentAtEnd(row: string): { text: string; start: number } | null {
	const trimmed = row.trimEnd();
	const found = LAST_WORD.exec(trimmed);
	if (!found || found.index === undefined) return null;
	const text = found[0];
	if (!FRAGMENT_START.test(text) && !text.includes('/')) return null;
	return { text, start: found.index };
}

/**
 * The first word of the row after a split, after its indent and one margin mark: where the rest
 * of a path would continue. `start` is its index in `row`.
 */
export function pathContinuationOf(row: string): { text: string; start: number } | null {
	const blank = /^\s*/u.exec(row)?.[0].length ?? 0;
	let start = blank;
	const gutter = GUTTER.exec(row.slice(start));
	if (gutter) start += gutter[0].length;
	const word = /^[^\s"'`<>|()[\]{},;=]+/u.exec(row.slice(start));
	return word ? { text: word[0], start } : null;
}

/**
 * The path a program split over two rows, when the two fragments put together are one.
 *
 * ⚠ A PROGRAM THAT DRAWS ITS OWN ROWS (a coding agent's TUI) BREAKS A LONG PATH WITH A NEWLINE AND AN
 * INDENT, WHICH THE TERMINAL DOES NOT KNOW IS A WRAP: the two rows are two lines, and neither half
 * is the path. The caller offers the join as one more question; the halves are still asked as
 * before. To keep this from turning every wrapped sentence into a request, the join must read as
 * a file the tables know (a known extension, or a bare name such as `Makefile`): `…/auto-1214/The`
 * is not asked about, `…/auto-1214/claude-home-writes.md` is.
 *
 * `fragment` is the end of the first row, `next` the first word of the second. The candidate's
 * indices are into `fragment + next`.
 */
export function findJoinedPathCandidate(fragment: string, next: string): PathCandidate | null {
	if (!fragment || !next) return null;
	if (!FRAGMENT_START.test(fragment) && !fragment.includes('/')) return null;
	const joined = fragment + next;
	const found = findPathCandidates(joined).find((one) => one.start === 0 && one.end > fragment.length);
	if (!found) return null;
	const name = found.path.split(/[/\\]/u).pop() ?? '';
	return knownFileType(name) || BARE_NAMES.has(name.toLowerCase()) ? found : null;
}
