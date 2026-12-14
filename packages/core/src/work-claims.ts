/**
 * Work claims: what a session says it is working on, and whether two claims overlap.
 *
 * ⚠ A CLAIM IS A SIGNAL, NOT A LOCK. Nothing here blocks, merges or stops anything: the
 * answer is "these two sessions said they would touch paths that can be the same file",
 * and what to do about it is a person's call (`docs/CLAIMS.md`).
 *
 * The path patterns are a deliberately small dialect, so that the overlap of two patterns
 * is decidable EXACTLY rather than guessed:
 *
 * - segments are separated by `/`; no leading `/`, no empty segment, no `.` or `..`;
 * - `**` is a whole segment and matches zero or more segments;
 * - `*` inside a segment matches any run of characters other than `/`;
 * - every other character is itself (`?`, `[`, `{` included).
 *
 * An empty list claims the whole repository, which is the pattern `**`.
 */

import { hasUnsafeText, MAX_MARKS } from './unsafe-text.js';
import { textLength } from './workflow-task.js';

/** What a refusal says of text `hasUnsafeText` finds, after the field's name. */
const UNSAFE_WORDS = `has a control or invisible character, a broken character, or more than ${MAX_MARKS} combining marks in a row.`;

export const CLAIM_STAGES = ['plan', 'implement', 'review', 'merge'] as const;
export type ClaimStage = (typeof CLAIM_STAGES)[number];

/**
 * The bounds of a claim. Every text bound counts characters as code points (`textLength`), as the
 * database column and the agent-local frame count them: an emoji is one character.
 */
export const CLAIM_LIMITS = {
	/** A repository name, in characters. */
	repo: 200,
	/**
	 * An issue key, in code points. As long as any subject key a run can carry (an owner of 39
	 * and a repository name of 100 make a GitHub key of about 150), so a claim can name the issue
	 * a run is about.
	 */
	issue: 200,
	branch: 200,
	/** Patterns in one claim. */
	paths: 50,
	/** One pattern, in characters. */
	path: 300,
	/**
	 * Segments in all of a claim's patterns together. It bounds the cost of comparing two
	 * claims (the product of their counts); 50 patterns ten folders deep still fit.
	 */
	segments: 512,
	/** How long a claim lives without being set again. */
	ttlDefaultSec: 24 * 60 * 60,
	ttlMinSec: 60,
	ttlMaxSec: 7 * 24 * 60 * 60,
	/** The overlapping pattern pairs reported for one pair of claims. */
	overlapPairs: 5,
} as const;

export function isClaimStage(value: unknown): value is ClaimStage {
	return typeof value === 'string' && (CLAIM_STAGES as readonly string[]).includes(value);
}

/** Why a value was refused: a stable code and a sentence that names the rule. */
export interface ClaimProblem {
	code: 'CLAIM_REPO_INVALID' | 'CLAIM_PATH_INVALID' | 'CLAIM_PATHS_TOO_MANY' | 'CLAIM_ISSUE_INVALID' | 'CLAIM_BRANCH_INVALID';
	message: string;
	/** The pattern's place in the list, for a path. */
	index?: number;
}

/** `https://user:secret@host/...`, `ssh://git@host/...`: a URL whose authority carries a user. */
const URL_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i;
/** `git@host:owner/name`: the scp form, whose part before `@` is a user. */
const SCP_USERINFO = /^[^\s/:@]+@[^\s/:]+:/;

/** The name sessions agree on, as it is compared: trimmed, letter case ignored. */
export function claimRepoKey(repo: string): string {
	return repo.trim().toLowerCase();
}

/** Why `repo` cannot name a repository in a claim, or null. It is compared after trimming. */
export function claimRepoProblem(repo: string): ClaimProblem | null {
	const value = repo.trim();
	const problem = (message: string): ClaimProblem => ({ code: 'CLAIM_REPO_INVALID', message });
	if (value.length === 0) return problem('The repository name is empty.');
	if (textLength(value) > CLAIM_LIMITS.repo) return problem(`The repository name is longer than ${CLAIM_LIMITS.repo} characters.`);
	if (hasUnsafeText(value)) return problem(`The repository name ${UNSAFE_WORDS}`);
	// ⚠ A CREDENTIAL MUST NOT BECOME A NAME. A remote copied from a config can carry a token
	// (`https://x-access-token:…@github.com/…`), and a claim is shown to everyone in the
	// organization, written to the audit trail and sent in notifications.
	if (URL_USERINFO.test(value) || SCP_USERINFO.test(value)) {
		return problem('The repository name looks like a remote with a user name or password in it; write it without them, such as github.com/owner/name or owner/name.');
	}
	return null;
}

/**
 * Why an issue key or a branch name, trimmed, cannot be part of a claim, or null. Empty is none.
 *
 * ⚠ THE SAME CHARACTERS AS A REPOSITORY AND A PATH ARE REFUSED (`hasUnsafeText`). A workflow
 * fills these in from a tracker's text, every session of the organization reads them, and
 * `pdmux-agent claim check` prints another session's issue in a terminal: an escape sequence
 * or a right-to-left override must not get that far. A NUL or half of a character would also
 * fail the write, and the audit entry of the change with it (`jsonb` refuses both).
 */
export function claimNameProblem(kind: 'issue' | 'branch', value: string): ClaimProblem | null {
	const trimmed = value.trim();
	const code = kind === 'issue' ? 'CLAIM_ISSUE_INVALID' : 'CLAIM_BRANCH_INVALID';
	const what = kind === 'issue' ? 'The issue key' : 'The branch name';
	const limit = kind === 'issue' ? CLAIM_LIMITS.issue : CLAIM_LIMITS.branch;
	if (textLength(trimmed) > limit) return { code, message: `${what} is longer than ${limit} characters.` };
	if (hasUnsafeText(trimmed)) return { code, message: `${what} ${UNSAFE_WORDS}` };
	return null;
}

/** Why `pattern` is outside the dialect, or null. */
export function claimPathProblem(pattern: string): string | null {
	if (pattern.length === 0) return 'A path pattern is empty; leave the list empty to claim the whole repository.';
	if (textLength(pattern) > CLAIM_LIMITS.path) return `A path pattern is longer than ${CLAIM_LIMITS.path} characters.`;
	if (hasUnsafeText(pattern)) return `A path pattern ${UNSAFE_WORDS}`;
	if (pattern.includes('\\')) return 'A path pattern has a \\; separate segments with /.';
	if (pattern.startsWith('/')) return 'A path pattern starts with /; patterns are relative to the repository root, such as src/lib/**.';
	for (const segment of pattern.split('/')) {
		if (segment.length === 0) return 'A path pattern has an empty segment (// or a trailing /).';
		if (segment === '.' || segment === '..') return 'A path pattern has a . or .. segment; name the path from the repository root.';
		if (segment !== '**' && segment.includes('**')) return '** must be a whole segment, as in src/**/test; use * inside a segment, as in *.ts.';
	}
	return null;
}

/** The first problem in a list of patterns, with its place, or null. */
export function claimPathsProblem(paths: readonly string[]): ClaimProblem | null {
	if (paths.length > CLAIM_LIMITS.paths) {
		return { code: 'CLAIM_PATHS_TOO_MANY', message: `A claim has at most ${CLAIM_LIMITS.paths} path patterns; claim a folder with ** instead of listing its files.` };
	}
	let segments = 0;
	for (const [index, pattern] of paths.entries()) {
		const message = claimPathProblem(pattern);
		if (message) return { code: 'CLAIM_PATH_INVALID', message, index };
		segments += pattern.split('/').length;
	}
	if (segments > CLAIM_LIMITS.segments) {
		return { code: 'CLAIM_PATHS_TOO_MANY', message: `A claim's patterns have at most ${CLAIM_LIMITS.segments} segments together; claim a folder with ** instead of listing its files.` };
	}
	return null;
}

/** The patterns a claim stands for: an empty list is the whole repository. */
export function claimEffectivePaths(paths: readonly string[]): readonly string[] {
	return paths.length > 0 ? paths : ['**'];
}

/** Whether `name` matches `pattern`, a segment with at least one `*`: the leftmost fit of each piece. */
function globMatches(pattern: string, name: string): boolean {
	const pieces = pattern.split('*');
	const head = pieces[0] ?? '';
	const tail = pieces[pieces.length - 1] ?? '';
	if (name.length < head.length + tail.length || !name.startsWith(head) || !name.endsWith(tail)) return false;
	const end = name.length - tail.length;
	let at = head.length;
	for (let k = 1; k < pieces.length - 1; k += 1) {
		const piece = pieces[k] ?? '';
		if (piece === '') continue;
		const found = name.indexOf(piece, at);
		if (found < 0 || found + piece.length > end) return false;
		at = found + piece.length;
	}
	return true;
}

/**
 * Whether some segment name matches both segment patterns, where `*` is any run of
 * characters and everything else is itself. Exact, and linear in the two lengths:
 *
 * - neither has a `*`: the same text;
 * - one has: the other is a name, matched piece by piece at the leftmost fit;
 * - both have: their literal heads (before the first `*`) agree as far as the shorter one
 *   goes, and so do their literal tails (after the last `*`). That is necessary, since every
 *   common name starts with both heads and ends with both tails; and it is enough, since the
 *   longer head, then every middle piece of the one, then every middle piece of the other,
 *   then the longer tail is a name each pattern matches (its stars take the rest).
 */
export function claimSegmentsIntersect(a: string, b: string): boolean {
	const firstA = a.indexOf('*');
	const firstB = b.indexOf('*');
	if (firstA < 0 && firstB < 0) return a === b;
	if (firstA < 0) return globMatches(b, a);
	if (firstB < 0) return globMatches(a, b);
	const headA = a.slice(0, firstA);
	const headB = b.slice(0, firstB);
	const tailA = a.slice(a.lastIndexOf('*') + 1);
	const tailB = b.slice(b.lastIndexOf('*') + 1);
	return (headA.startsWith(headB) || headB.startsWith(headA)) && (tailA.endsWith(tailB) || tailB.endsWith(tailA));
}

/** A pattern's segments, with `**`/`**` folded into one `**` (it means the same). */
function segmentsOf(pattern: string): string[] {
	const out: string[] = [];
	for (const segment of pattern.split('/')) {
		if (segment === '**' && out[out.length - 1] === '**') continue;
		out.push(segment);
	}
	return out;
}

/**
 * Whether some path matches both patterns. The same reachability one level up: `**` may end
 * or take one segment of the other side (any segment pattern has a name it matches), and two
 * segment patterns move together when some name matches both. Paths are compared with their
 * letter case, as a file system on Linux does.
 *
 * Cost: one cell per pair of segments, and a linear segment comparison (cached per pair) where
 * neither side is `**`. Two claims therefore cost at most the product of their segment counts,
 * which `CLAIM_LIMITS.segments` bounds: measured 2026-12-14 (Bun 1.4.4, Linux), two claims of
 * 50 patterns of 300 characters built to be slow took about 300 ms before that bound and a few
 * ms with it; real patterns (`src/lib/**`) take microseconds.
 */
export function claimPatternsIntersect(a: string, b: string): boolean {
	return segmentPathsIntersect(segmentsOf(a), segmentsOf(b), new Map());
}

function segmentPathsIntersect(left: readonly string[], right: readonly string[], cache: Map<string, boolean>): boolean {
	const n = left.length;
	const m = right.length;
	const width = m + 1;
	const reach = new Uint8Array((n + 1) * width);
	reach[n * width + m] = 1;
	const meet = (x: string, y: string): boolean => {
		if (x === y) return true;
		const key = `${x}\u0000${y}`;
		let known = cache.get(key);
		if (known === undefined) {
			known = claimSegmentsIntersect(x, y);
			cache.set(key, known);
		}
		return known;
	};
	for (let i = n; i >= 0; i -= 1) {
		for (let j = m; j >= 0; j -= 1) {
			if (i === n && j === m) continue;
			const x = i < n ? left[i] : undefined;
			const y = j < m ? right[j] : undefined;
			let ok = false;
			if (x === '**') ok = reach[(i + 1) * width + j] === 1 || (y !== undefined && reach[i * width + j + 1] === 1);
			else if (y === '**') ok = reach[i * width + j + 1] === 1 || (x !== undefined && reach[(i + 1) * width + j] === 1);
			else ok = x !== undefined && y !== undefined && reach[(i + 1) * width + j + 1] === 1 && meet(x, y);
			reach[i * width + j] = ok ? 1 : 0;
		}
	}
	return reach[0] === 1;
}

/** What `claimOverlap` compares: an owner (any string that names one), a repository and its patterns. */
export interface ClaimShape {
	owner: string;
	repo: string;
	paths: readonly string[];
}

export interface ClaimPatternPair {
	/** A pattern of the first claim (`**` for a claim on the whole repository). */
	mine: string;
	theirs: string;
}

export interface ClaimOverlap {
	/** At most `max` pairs of patterns that can name the same path. */
	pairs: ClaimPatternPair[];
	/** More pairs overlap than `pairs` lists. */
	truncated: boolean;
}

/**
 * How two claims overlap, or null when they do not: the same repository (letter case
 * ignored), different owners, and a path both can name. A claim never overlaps its own
 * owner's: one session's two claims are one person's plan.
 */
export function claimOverlap(mine: ClaimShape, theirs: ClaimShape, max: number = CLAIM_LIMITS.overlapPairs): ClaimOverlap | null {
	if (mine.owner === theirs.owner) return null;
	if (claimRepoKey(mine.repo) !== claimRepoKey(theirs.repo)) return null;
	const pairs: ClaimPatternPair[] = [];
	const cache = new Map<string, boolean>();
	const theirSegments = claimEffectivePaths(theirs.paths).map((pattern) => [pattern, segmentsOf(pattern)] as const);
	for (const a of claimEffectivePaths(mine.paths)) {
		const mineSegments = segmentsOf(a);
		for (const [b, segments] of theirSegments) {
			if (!segmentPathsIntersect(mineSegments, segments, cache)) continue;
			if (pairs.length >= max) return { pairs, truncated: true };
			pairs.push({ mine: a, theirs: b });
		}
	}
	return pairs.length > 0 ? { pairs, truncated: false } : null;
}
