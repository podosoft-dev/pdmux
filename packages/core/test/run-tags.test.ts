import { describe, expect, it } from 'vitest';
import {
	cleanRunTags,
	joinIsolated,
	cleanupKindRefusal,
	parseWorkflow,
	RUN_TAG_LIMITS,
	sessionRun,
	slotRun,
	WORKFLOW_SCHEMA,
	type GridHost,
	type TerminalSlot,
	type WorkflowIssue,
} from '../src/index.js';

const at = { x: 0, y: 0 };

/** pick → tag, with `tag` as given and an optional clean-up that holds `cleanupStep`. */
function flow(tag: Record<string, unknown>, cleanupStep?: Record<string, unknown>): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Tags',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'tag', type: 'session.tag', position: at, ...tag },
			...(cleanupStep ? [{ id: 'clean', type: 'cleanup.start', config: { when: 'both' }, position: at }, { id: 'look', position: at, ...cleanupStep }] : []),
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'tag', when: 'success' },
			...(cleanupStep ? [{ id: 'c1', from: 'clean', to: 'look', when: 'success' }] : []),
		],
	};
}

const issuesOf = (raw: Record<string, unknown>): WorkflowIssue[] => {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues;
};

describe('[TC-PDFLOW-324] session.tag takes a session and up to four templates', () => {
	it('[TC-PDFLOW-324] accepts none, one and four, with templates', () => {
		for (const tags of [[], ['one'], ['a', 'b', 'c', 'd'], ['pass {{ inputs.n }}']]) {
			expect(issuesOf(flow({ config: { tags } })).map((issue) => issue.code), JSON.stringify(tags)).not.toContain('FIELD_INVALID');
		}
		// Absent is the same as empty: it clears.
		expect(issuesOf(flow({ config: {} }))).toEqual([]);
	});

	it('[TC-PDFLOW-324] refuses a fifth tag, a non-text tag and an unknown template', () => {
		expect(RUN_TAG_LIMITS).toEqual({ count: 4, length: 32 });
		expect(issuesOf(flow({ config: { tags: ['a', 'b', 'c', 'd', 'e'] } })).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
		expect(issuesOf(flow({ config: { tags: [1] } })).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
		expect(issuesOf(flow({ config: { tags: ['{{ nodes.nowhere.output.x }}'] } })).map((issue) => issue.code)).toEqual(['TEMPLATE_UNKNOWN_NODE']);
	});

	it('[TC-PDFLOW-324] names the pick like every session step, and needs one', () => {
		expect(issuesOf(flow({ config: { session: 'pick', tags: ['x'] } }))).toEqual([]);
		expect(issuesOf(flow({ config: { session: 'tag', tags: ['x'] } })).map((issue) => issue.code)).toEqual(['SESSION_REF_INVALID']);
	});
});

describe('[TC-PDFLOW-325] the tags a step sets are trimmed, cut by code points and never empty', () => {
	it('[TC-PDFLOW-325] trims, drops empty ones and keeps four in order', () => {
		expect(cleanRunTags(['  a ', '', '   ', 'b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd']);
		expect(cleanRunTags([])).toEqual([]);
	});

	it('[TC-PDFLOW-325] cuts at 32 characters and never inside an emoji', () => {
		const emoji = '\u{1F600}';
		// 31 letters then an emoji of two UTF-16 units: a cut by units would end on half of it.
		expect(cleanRunTags([`${'a'.repeat(31)}${emoji}${emoji}`])).toEqual([`${'a'.repeat(31)}${emoji}`]);
		expect(cleanRunTags([emoji.repeat(40)])).toEqual([emoji.repeat(32)]);
		const [cut] = cleanRunTags(['b'.repeat(40)]);
		expect(cut).toHaveLength(32);
		// Spaces at the cut do not leave a tag that ends in one.
		expect(cleanRunTags([`${'c'.repeat(31)}  tail`])).toEqual(['c'.repeat(31)]);
		for (const tag of cleanRunTags([`${'a'.repeat(31)}${emoji}${emoji}`])) expect(tag).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
	});
});

describe('[TC-PDFLOW-331] a clean-up has no tags to set, and says why', () => {
	it('[TC-PDFLOW-331] refuses session.tag with the sentence that the tags ended with the lease', () => {
		const sentence = cleanupKindRefusal('session.tag');
		expect(sentence).toMatch(/no tags to set.*ended with its lease/);
		const issues = issuesOf(flow({ config: { tags: ['x'] } }, { type: 'session.tag', config: { session: 'pick', tags: ['x'] } }));
		expect(issues.map((issue) => issue.message)).toContain(sentence);
		// Not the general sentence about sessions.
		expect(sentence).not.toMatch(/cannot use a session/);
	});
});

describe('[TC-PDFLOW-334] the run chip is there exactly while the lease row is, typing or not', () => {
	const run = { runId: 'r1', label: 'acme/app#7', subject: true, tags: ['plan'] };

	it('[TC-PDFLOW-334] the chip shows while the run holds the session, and stays after a person typed', () => {
		expect(sessionRun({ run, intervenedAt: null })).toEqual(run);
		expect(sessionRun({ run })).toEqual(run);
		expect(sessionRun({ run, intervenedAt: '2026-12-14T10:00:00.000Z' })).toEqual(run);
	});

	it('[TC-PDFLOW-334] no chip without a run or without a lease: it goes when the row goes', () => {
		expect(sessionRun(undefined)).toBeNull();
		expect(sessionRun(null)).toBeNull();
		expect(sessionRun({ intervenedAt: null })).toBeNull();
	});

	it('[TC-PDFLOW-334] a pane finds it through its session, by the identity the grid uses', () => {
		const slot: TerminalSlot = { id: 's', hostId: 'h', kind: 'attach', backend: 'tmux', session: 'w1', tmuxId: '$1', intent: 'attach' };
		const hosts = (lease: unknown): GridHost[] => [{ id: 'h', name: 'h', online: true, sessions: [{ backend: 'tmux', tmuxId: '$1', name: 'w1', automation: { lease } as never }] }];
		expect(slotRun(slot, hosts({ run }))).toEqual(run);
		expect(slotRun(slot, hosts({ run, intervenedAt: '2026-12-14T10:00:00.000Z' }))).toEqual(run);
		expect(slotRun(slot, hosts(null))).toBeNull();
		expect(slotRun({ ...slot, tmuxId: '$2', session: 'other' }, hosts({ run }))).toBeNull();
	});

	it('[TC-PDFLOW-486] an offline host shows no chip, the same answer the list gives', () => {
		const slot: TerminalSlot = { id: 's', hostId: 'h', kind: 'attach', backend: 'tmux', session: 'w1', tmuxId: '$1', intent: 'attach' };
		const offline: GridHost[] = [{ id: 'h', name: 'h', online: false, sessions: [{ backend: 'tmux', tmuxId: '$1', name: 'w1', automation: { lease: { run } } as never }] }];
		expect(slotRun(slot, offline)).toBeNull();
	});
});

describe('[TC-PDFLOW-479] text from an issue is cleaned before it is cut and again before it is drawn', () => {
	// "‮gnp.exe‬ fix" draws as "exe.png fix": the override reorders the file name it sits in.
	const override = '\u202egnp.exe\u202c fix';

	it('[TC-PDFLOW-479] a tag loses direction and control characters, then is cut on whole code points', () => {
		expect(cleanRunTags([override])).toEqual(['gnp.exe fix']);
		expect(cleanRunTags(['a\u200bb\u0007c\u2066d'])).toEqual(['abcd']);
		const long = `${'a'.repeat(31)}\u{1F600}\u{1F600}`;
		expect(cleanRunTags([long])).toEqual([`${'a'.repeat(31)}\u{1F600}`]);
		// Dropped characters do not count toward the 32.
		expect(cleanRunTags([`${'b'.repeat(32)}\u202e`])).toEqual(['b'.repeat(32)]);
	});

	it('[TC-PDFLOW-479] an older row is cleaned at the read: label and tags, never the run id', () => {
		const run = sessionRun({ run: { runId: 'r1', label: override, subject: true, tags: [override, '\u200b'] } });
		expect(run).toMatchObject({ runId: 'r1', label: 'gnp.exe fix', tags: ['gnp.exe fix'] });
		expect(sessionRun({ run: { runId: 'r1234567890', label: '\u202e', subject: false, tags: [] } })?.label).toBe('r1234567');
	});

	it('[TC-PDFLOW-479] a joined line isolates every item, so one cannot reorder the next', () => {
		expect(joinIsolated(['a', 'b'], ', ')).toBe('\u2068a\u2069, \u2068b\u2069');
		expect(joinIsolated([], ', ')).toBe('');
	});
});
