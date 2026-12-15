/**
 * Seen overlaps (`docs/CLAIMS.md` §9): what pdmux SEES, next to what claims SAY.
 *
 * Two checkouts of one repository on different hosts of an organization, both with
 * changes not yet committed, where at least one changed file is the same. The
 * repository is the address each host made of its `origin` remote (`host/path`,
 * credentials dropped on the host); a folder name is never used, since two folders
 * called `app` are not one repository.
 *
 * Computed when asked from the stored reports, never stored, and nothing is refused
 * because of it.
 */
import { hasUnsafeText } from './unsafe-text.js';
import { claimRepoKey } from './work-claims.js';
import { textLength } from './workflow-task.js';

export const SEEN_OVERLAP_LIMITS = {
	/** Changed files read from one checkout's stored working diff. */
	filesPerCheckout: 500,
	/** Pairs answered for one organization; past it the answer says "at least". */
	pairs: 20,
	/** Same files named in one pair; the count stays exact. */
	filesShown: 10,
	/** The address, in code points: as long as a claim's repository. */
	origin: 200,
} as const;

export type SeenOverlapLimits = { readonly [K in keyof typeof SEEN_OVERLAP_LIMITS]: number };

/**
 * How old a report may be and still count: two collection passes of the
 * organization's Git interval, and never less than five minutes. One missed pass
 * (a busy host, a reconnect) must not hide an overlap; a host that stopped reporting
 * must not keep one alive.
 */
export function seenFreshnessSec(gitIntervalSec: number): number {
	return Math.max(300, 2 * Math.max(0, gitIntervalSec));
}

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*(:[0-9]{1,5})?$/;

/**
 * The address as the server keeps it, or null. The agent made it; this checks the
 * form again, because a host's report is outside text: lower-case host, a path of
 * at least one segment, no `.git`, no trailing slash, nothing a credential or a
 * query could hide in, and no character a claim's repository refuses.
 */
export function seenRepoOrigin(value: unknown): string | null {
	if (typeof value !== 'string' || value.length === 0) return null;
	if (textLength(value) > SEEN_OVERLAP_LIMITS.origin || hasUnsafeText(value)) return null;
	const slash = value.indexOf('/');
	if (slash <= 0 || !HOST.test(value.slice(0, slash))) return null;
	const segments = value.slice(slash + 1).split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
	if (/[\s\\?#@]/u.test(value) || value.endsWith('.git')) return null;
	return value;
}

export interface SeenCheckout {
	repoId: string;
	hostId: string;
	/** The checkout's folder name on that host. */
	name: string;
	branch: string | null;
	/** `seenRepoOrigin` form. */
	origin: string;
	/** Changed paths (staged, unstaged, untracked). */
	files: readonly string[];
	/** False when the host's list was cut (a large working diff): a count is then "at least". */
	filesComplete: boolean;
}

export interface SeenSide {
	repoId: string;
	hostId: string;
	name: string;
	branch: string | null;
}

export interface SeenOverlap {
	repo: string;
	a: SeenSide;
	b: SeenSide;
	sameBranch: boolean;
	/** The same files, sorted, at most `filesShown`. */
	files: string[];
	count: number;
	/** True when either side's list was cut, so more files may be the same. */
	countAtLeast: boolean;
}

export interface SeenOverlapResult {
	overlaps: SeenOverlap[];
	/** True when there were more pairs than `pairs`: the list is "at least". */
	more: boolean;
}

function side(checkout: SeenCheckout): SeenSide {
	return { repoId: checkout.repoId, hostId: checkout.hostId, name: checkout.name, branch: checkout.branch };
}

/** The changed files of two checkouts of one repository on different hosts, compared. */
export function seenOverlaps(checkouts: readonly SeenCheckout[], limits: SeenOverlapLimits = SEEN_OVERLAP_LIMITS): SeenOverlapResult {
	const groups = new Map<string, SeenCheckout[]>();
	for (const checkout of checkouts) {
		const key = claimRepoKey(checkout.origin);
		groups.set(key, [...(groups.get(key) ?? []), checkout]);
	}
	const overlaps: SeenOverlap[] = [];
	for (const key of [...groups.keys()].sort()) {
		const group = [...groups.get(key)!].sort((x, y) => x.hostId.localeCompare(y.hostId) || x.repoId.localeCompare(y.repoId));
		if (new Set(group.map((checkout) => checkout.hostId)).size < 2) continue;
		const sides = group.map((checkout) => ({
			checkout,
			files: new Set(checkout.files.slice(0, limits.filesPerCheckout)),
			complete: checkout.filesComplete && checkout.files.length <= limits.filesPerCheckout,
		}));
		for (const [index, x] of sides.entries()) {
			for (const y of sides.slice(index + 1)) {
				if (x.checkout.hostId === y.checkout.hostId) continue;
				const same = [...x.files].filter((path) => y.files.has(path)).sort();
				if (same.length === 0) continue;
				if (overlaps.length === limits.pairs) return { overlaps, more: true };
				overlaps.push({
					repo: x.checkout.origin,
					a: side(x.checkout),
					b: side(y.checkout),
					sameBranch: x.checkout.branch !== null && x.checkout.branch === y.checkout.branch,
					files: same.slice(0, limits.filesShown),
					count: same.length,
					countAtLeast: !x.complete || !y.complete,
				});
			}
		}
	}
	return { overlaps, more: false };
}
