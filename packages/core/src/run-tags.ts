import { dropUnsafeText } from './unsafe-text.js';
import { cutText } from './workflow-task.js';

/**
 * What a workflow run says on the session it holds (`session.tag`): at most `count` tags of at most
 * `length` characters each. The run's chip, with no configuration, comes first and is not one of them.
 */
export const RUN_TAG_LIMITS = { count: 4, length: 32 } as const;

/**
 * The tags a `session.tag` step sets from its rendered templates: each trimmed, cut to `length`
 * characters counted in code points (never inside an emoji), trimmed again, and dropped when empty.
 * At most `count` are kept, in order. An empty answer clears the run's tags.
 *
 * ⚠ THE TEXT CAN COME FROM AN ISSUE. This is the one place it is cut; it is never logged or audited. The
 * characters that reorder or hide text (`unsafe-text.ts`, one set for every kind of shared text) are dropped
 * before the cut, so a title cannot make one chip read as another in somebody else's head.
 */
export function cleanRunTags(rendered: readonly string[]): string[] {
	const tags: string[] = [];
	for (const raw of rendered) {
		const tag = cutText(cleanRunText(raw).trim(), RUN_TAG_LIMITS.length).trim();
		if (tag !== '' && tags.length < RUN_TAG_LIMITS.count) tags.push(tag);
	}
	return tags;
}

/** Text a run puts on a screen (a tag, the run's label), without the unsafe set and on one line. */
export function cleanRunText(value: string): string {
	return dropUnsafeText(value, { lines: false });
}

/** What a workflow run shows on a session it holds. */
export interface SessionRun {
	runId: string;
	/** The run's subject, or its workflow's name when it has none. */
	label: string;
	/** Whether `label` is the run's subject. */
	subject?: boolean;
	tags: readonly string[];
	/** Whether the run is a dry run: the hold is real, so its chip shows, and says it is a rehearsal. */
	dryRun?: boolean;
}

/** A session's lease as the host view reports it, reduced to what the run's chip needs. */
export interface GridSessionLease {
	intervenedAt?: string | null;
	run?: SessionRun;
}

/**
 * The run chip and tags a session shows, or null.
 *
 * ⚠ THE CHIP IS THERE EXACTLY WHILE THE LEASE ROW IS (and its run is open: the server only names runs that
 * still hold). A person who typed into the session (`intervenedAt`) has not taken it: the run still holds it,
 * and a head that stopped saying so would tell the next person the terminal is free. That a person stepped in
 * is the state word's job.
 *
 * ⚠ ALSO CLEANED HERE: a row an older server stored may hold text it would now drop, so what is drawn is
 * cleaned where it is read as well as where it is set.
 */
export function sessionRun(lease: GridSessionLease | null | undefined): SessionRun | null {
	const run = lease?.run;
	if (!run) return null;
	const label = cleanRunText(run.label).trim();
	const tags = cleanRunTags(run.tags);
	return { ...run, label: label === '' ? run.runId.slice(0, 8) : label, tags };
}

/**
 * Items joined into one string for a name or a tooltip, each isolated from its neighbours (first strong
 * isolate to pop): one tag's right-to-left text cannot reorder the items after it. Plain items are unchanged
 * in how they read.
 */
export function joinIsolated(items: readonly string[], separator: string): string {
	return items.map((item) => `\u2068${item}\u2069`).join(separator);
}
