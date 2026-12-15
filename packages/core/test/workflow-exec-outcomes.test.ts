import { describe, expect, it } from 'vitest';
import {
	cutText,
	edgeConditions,
	EXEC_OUTCOMES_MAX,
	execFirstLine,
	execPatternIssue,
	execOutcomeWarnings,
	type PatternMatcher,
	matchExecOutcome,
	parseWorkflow,
	TASK_LINE_MAX,
	TASK_PATTERN_QUANTIFIERS,
	taskPatternIssue,
	WORKFLOW_SCHEMA,
	type ExecOutcome,
	type WorkflowIssue,
	planRunContinue,
	givenBranchProblem,
	traceWorkflow,
} from '../src/index.js';

const at = { x: 0, y: 0 };

/** A trigger, a command and a node per outcome after it, joined by a notification that reads what the command set. */
function flow(config: Record<string, unknown>, edges: Array<[string, string]> = [], extra: Record<string, unknown>[] = []): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Outcomes',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'check', type: 'host.exec', config: { hostId: '11111111-1111-4111-8111-111111111111', command: 'deploy-check', ...config }, position: at },
			{ id: 'a', type: 'delay', config: { ms: 1_000 }, position: at },
			{ id: 'b', type: 'delay', config: { ms: 1_000 }, position: at },
			...extra,
		],
		edges: [{ id: 'e0', from: 'start', to: 'check', when: 'success' }, { id: 'oa', from: 'start', to: 'a', when: 'success' }, { id: 'ob', from: 'start', to: 'b', when: 'success' }, ...edges.map(([to, when], index) => ({ id: `e${index + 1}`, from: 'check', to, when }))],
	};
}

const outcomes = (...names: string[]): Record<string, unknown>[] => names.map((name, index) => ({ name, when: { exit: index + 10 } }));

function issuesOf(raw: Record<string, unknown>): WorkflowIssue[] {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues;
}
const codes = (raw: Record<string, unknown>): string[] => issuesOf(raw).map((issue) => `${issue.code} ${issue.path}`);

describe('[TC-PDFLOW-353] a command with outcomes is checked when it is saved', () => {
	it('takes outcomes by exit code, by pattern and by both, and they are the branches of the node', () => {
		const parsed = parseWorkflow(
			flow(
				{
					outcomes: [
						{ name: 'stale', when: { exit: 2 } },
						{ name: 'busy', when: { exit: [3, 4], match: '^BUSY\\b' }, set: { title: 'Busy: {{ nodes.start.output.type }}' } },
						{ name: 'fresh', when: { match: '^FRESH' } },
					],
				},
				[['a', 'stale'], ['b', 'busy']],
			),
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const node = parsed.definition.nodes.find((candidate) => candidate.id === 'check');
		expect(node && edgeConditions(node, parsed.definition)).toEqual(['success', 'failure', 'stale', 'busy', 'fresh']);
	});

	it('leaves a command without outcomes exactly as it was', () => {
		const parsed = parseWorkflow(flow({}, [['a', 'success'], ['b', 'failure']]));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const node = parsed.definition.nodes.find((candidate) => candidate.id === 'check');
		expect(node && edgeConditions(node, parsed.definition)).toEqual(['success', 'failure']);
	});

	it('refuses more than eight outcomes and an empty list', () => {
		const names = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
		expect(EXEC_OUTCOMES_MAX).toBe(8);
		expect(codes(flow({ outcomes: outcomes(...names) }))).toEqual([]);
		expect(codes(flow({ outcomes: outcomes(...names, 'a9') }))).toEqual(['EXEC_OUTCOMES_TOO_MANY nodes[1].config.outcomes']);
		expect(codes(flow({ outcomes: [] }))).toEqual(['FIELD_INVALID nodes[1].config.outcomes']);
	});

	it('refuses a name that is not a name, is built in, or appears twice', () => {
		expect(codes(flow({ outcomes: outcomes('Stale') }))).toEqual(['EXEC_OUTCOME_NAME nodes[1].config.outcomes[0].name']);
		expect(codes(flow({ outcomes: outcomes('a'.repeat(33)) }))).toEqual(['EXEC_OUTCOME_NAME nodes[1].config.outcomes[0].name']);
		expect(codes(flow({ outcomes: outcomes('success') }))).toEqual(['EXEC_OUTCOME_RESERVED nodes[1].config.outcomes[0].name']);
		expect(codes(flow({ outcomes: outcomes('failure') }))).toEqual(['EXEC_OUTCOME_RESERVED nodes[1].config.outcomes[0].name']);
		expect(codes(flow({ outcomes: [...outcomes('stale'), { name: 'stale', when: { exit: 5 } }] }))).toEqual(['EXEC_OUTCOME_DUPLICATE nodes[1].config.outcomes[1].name']);
	});

	it('refuses an outcome that says nothing about when it is taken', () => {
		expect(codes(flow({ outcomes: [{ name: 'stale', when: {} }] }))).toEqual(['EXEC_OUTCOME_WHEN nodes[1].config.outcomes[0].when']);
		expect(codes(flow({ outcomes: [{ name: 'stale' }] }))).toEqual(['EXEC_OUTCOME_WHEN nodes[1].config.outcomes[0].when']);
	});

	it('refuses an exit code that no process reports, and a list that is empty or long', () => {
		const bad = (exit: unknown): string[] => codes(flow({ outcomes: [{ name: 'stale', when: { exit } }] }));
		expect(bad(256)).toEqual(['EXEC_OUTCOME_EXIT nodes[1].config.outcomes[0].when.exit']);
		expect(bad(-1)).toEqual(['EXEC_OUTCOME_EXIT nodes[1].config.outcomes[0].when.exit']);
		expect(bad(1.5)).toEqual(['EXEC_OUTCOME_EXIT nodes[1].config.outcomes[0].when.exit']);
		expect(bad([])).toEqual(['EXEC_OUTCOME_EXIT nodes[1].config.outcomes[0].when.exit']);
		expect(bad([1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual(['EXEC_OUTCOME_EXIT nodes[1].config.outcomes[0].when.exit']);
		expect(bad([0, 255])).toEqual([]);
	});

	it('refuses the values it cannot keep: too many, a bad name, a template too long or not closed', () => {
		const set = (value: Record<string, unknown>): string[] => codes(flow({ outcomes: [{ name: 'stale', when: { exit: 2 }, set: value }] }));
		const nine = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((key) => [key, 'x']));
		expect(set(nine)).toEqual(['EXEC_VALUES_TOO_MANY nodes[1].config.outcomes[0].set']);
		expect(set({ Title: 'x' })).toEqual(['EXEC_VALUE_NAME nodes[1].config.outcomes[0].set.Title']);
		expect(set({ title: 'x'.repeat(201) })).toEqual(['EXEC_VALUE_TEMPLATE nodes[1].config.outcomes[0].set.title']);
		expect(set({ title: 'x'.repeat(200) })).toEqual([]);
		// Counted in code points, as the rest of a workflow's text is cut: 200 emoji are 400 UTF-16 units.
		expect(set({ title: '😀'.repeat(200) })).toEqual([]);
		expect(set({ title: 'Stale {{ nodes.start.output.type' })).toEqual(['TEMPLATE_SYNTAX nodes[1].config.outcomes[0].set.title']);
		expect(set({ title: 'Stale {{ nodes.later.output.x }}' })).toEqual(['TEMPLATE_UNKNOWN_NODE nodes[1].config.outcomes']);
	});

	it('refuses a field it does not know on an outcome or its condition', () => {
		expect(codes(flow({ outcomes: [{ name: 'stale', when: { exit: 2, regex: 'x' }, then: 'a' }] }))).toEqual([
			'UNKNOWN_FIELD nodes[1].config.outcomes[0].then',
			'UNKNOWN_FIELD nodes[1].config.outcomes[0].when.regex',
		]);
	});
});

describe('[TC-PDFLOW-354] a pattern is held to what cannot make the server spend unbounded time', () => {
	const pattern = (value: unknown): string[] => codes(flow({ outcomes: [{ name: 'stale', when: { match: value } }] }));

	it('refuses what the condition node refuses, and what makes matching grow faster than a small power of the line', () => {
		expect(pattern('(')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('x'.repeat(201))).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern(7)).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('(a+)+$')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('(a|aa)*b')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('(a)\\1')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		expect(pattern('a*b*c*d*')).toEqual(['EXEC_OUTCOME_PATTERN nodes[1].config.outcomes[0].when.match']);
		// The command and the task share the one guard, and so the one bound.
		expect(TASK_PATTERN_QUANTIFIERS).toBe(3);
		expect(pattern('.*.*.*x')).toEqual([]);
		expect(taskPatternIssue('a*b*c*d*')).toMatch(/at most 3/);
		expect(execPatternIssue('a*b*c*d*')).toMatch(/Prefer exit codes, or make the command print a fixed first line/);
	});

	// The guard counts repeats and does not bound a match: `?` and `|` are free. The protection is the time bound of
	// whoever supplies the match, so what this function owes is that every pattern goes to the supplier and none runs here.
	const unbounded = [
		['optional groups, three times over', `${'(?:a?a?a?a?a?a?a?a?a?a?)?'.repeat(3)}`],
		['twenty-three alternations of overlapping words', '(?:a|aa)'.repeat(23)],
		['a group of optional words', '(?:a?){12}b'],
	] as const;

	it.each(unbounded)('accepts %s at save, so the match must be bounded by the supplier', (_name, text) => {
		expect(pattern(text), text).toEqual([]);
	});

	it.each(unbounded)('puts %s to the supplier and runs nothing itself', async (_name, text) => {
		const asked: Array<[string, string, string]> = [];
		const spy: PatternMatcher = (pattern, line, answer) => {
			asked.push([pattern, line, answer]);
			return Promise.resolve(true);
		};
		const line = `${'a'.repeat(40)}b`;
		const natives: string[] = [];
		const NativeRegExp = globalThis.RegExp;
		globalThis.RegExp = new Proxy(NativeRegExp, {
			construct(target, args, newTarget) {
				natives.push(String(args[0]));
				return Reflect.construct(target, args, newTarget);
			},
		});
		try {
			const taken = await matchExecOutcome([{ name: 'slow', when: { match: text } }], { exitCode: 0, line }, spy);
			expect(taken?.name).toBe('slow');
		} finally {
			globalThis.RegExp = NativeRegExp;
		}
		expect(asked).toEqual([[text, line, 'test']]);
		expect(natives).toEqual([]);
	});

	it('does not ask the supplier when the exit code already rules the outcome out, or the command has no exit code', async () => {
		const asked: string[] = [];
		const spy: PatternMatcher = (pattern) => {
			asked.push(pattern);
			return Promise.resolve(true);
		};
		expect(await matchExecOutcome([{ name: 'a', when: { exit: 2, match: 'x' } }], { exitCode: 1, line: 'x' }, spy)).toBeNull();
		expect(await matchExecOutcome([{ name: 'a', when: { match: 'x' } }], { exitCode: -1, line: 'x' }, spy)).toBeNull();
		expect(asked).toEqual([]);
	});

	it('takes the patterns people write for a first line', () => {
		for (const ok of ['^STALE\\b', 'error: (disk|memory) full', '^\\d+ files? changed$', '^(OK|WARN)', '[a-z]+-\\d{3,5}']) expect(pattern(ok), ok).toEqual([]);
	});
});

describe('[TC-PDFLOW-355] the first line is cut on whole characters', () => {
	it('is the text before the first line break, and a carriage return goes with it', () => {
		expect(execFirstLine('STALE 3 files\nsecond\nthird')).toBe('STALE 3 files');
		expect(execFirstLine('STALE\r\nsecond')).toBe('STALE');
		// A lone carriage return ends a line too (a progress bar, an old Mac file).
		expect(execFirstLine('STALE\rsecond')).toBe('STALE');
		expect(execFirstLine('\rafter')).toBe('');
		expect(execFirstLine('\nafter a blank line')).toBe('');
		expect(execFirstLine('only')).toBe('only');
		expect(execFirstLine('')).toBe('');
		expect(execFirstLine('﻿BOM then text\nx')).toBe('BOM then text');
	});

	it('is cut at the same length as a task result, never inside an emoji', () => {
		expect(TASK_LINE_MAX).toBe(200);
		// 199 letters and then an emoji: the emoji is the 200th character and stays whole.
		const keep = `${'a'.repeat(199)}😀tail`;
		expect(execFirstLine(keep)).toBe(`${'a'.repeat(199)}😀`);
		// 200 letters and then an emoji: the cut falls before it, and nothing half-written is left.
		const drop = `${'a'.repeat(200)}😀tail`;
		expect(execFirstLine(drop)).toBe('a'.repeat(200));
		for (const line of [execFirstLine(keep), execFirstLine(drop), execFirstLine('😀'.repeat(500))]) {
			expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(line)).toBe(false);
			expect([...line].length).toBeLessThanOrEqual(200);
		}
		expect([...execFirstLine('😀'.repeat(500))]).toHaveLength(200);
		expect(execFirstLine('x'.repeat(100_000))).toBe('x'.repeat(200));
	});

	it('agrees with cutText, the one function that cuts text a run keeps', () => {
		const line = '😀'.repeat(150) + 'é'.repeat(100);
		expect(execFirstLine(line)).toBe(cutText(line, 200));
	});
});

describe('[TC-PDFLOW-356] the outcome a result chooses', async () => {
	const list: ExecOutcome[] = [
		{ name: 'stale', when: { exit: 2 } },
		{ name: 'busy', when: { exit: [3, 4], match: '^BUSY' } },
		{ name: 'fresh', when: { match: '^FRESH' } },
		{ name: 'never', when: {} },
	];
	const supplier: PatternMatcher = (pattern, line) => {
		try {
			return Promise.resolve(new RegExp(pattern, 'u').test(line));
		} catch {
			return Promise.resolve(false);
		}
	};
	const pick = async (exitCode: number, line: string): Promise<string | null> => (await matchExecOutcome(list, { exitCode, line }, supplier))?.name ?? null;

	it('takes an exit code, a list of them, a line, and both together', async () => {
		expect(await pick(2, 'anything')).toBe('stale');
		expect(await pick(3, 'BUSY now')).toBe('busy');
		expect(await pick(4, 'BUSY now')).toBe('busy');
		// Both must hold: the code without the line, and the line without the code, are not it.
		expect(await pick(3, 'idle')).toBeNull();
		expect(await pick(9, 'BUSY now')).toBeNull();
		expect(await pick(0, 'FRESH start')).toBe('fresh');
		expect(await pick(1, 'FRESH start')).toBe('fresh');
	});

	it('tries them in the order written and takes the first', async () => {
		const overlap: ExecOutcome[] = [
			{ name: 'broad', when: { match: 'build' } },
			{ name: 'narrow', when: { exit: 1, match: '^build failed' } },
		];
		expect((await matchExecOutcome(overlap, { exitCode: 1, line: 'build failed' }, supplier))?.name).toBe('broad');
		expect((await matchExecOutcome([...overlap].reverse(), { exitCode: 1, line: 'build failed' }, supplier))?.name).toBe('narrow');
	});

	it('takes no outcome from a result without an exit code (never started, killed by a signal)', async () => {
		expect(await pick(-1, 'STALE')).toBeNull();
		expect(await matchExecOutcome([{ name: 'empty', when: { match: '^$' } }], { exitCode: -1, line: '' }, supplier)).toBeNull();
	});

	it('takes nothing when nothing matches, and never an outcome that says nothing', async () => {
		expect(await pick(1, 'plain')).toBeNull();
		expect(await matchExecOutcome([], { exitCode: 0, line: '' }, supplier)).toBeNull();
		expect(await matchExecOutcome([{ name: 'any', when: {} }], { exitCode: 0, line: '' }, supplier)).toBeNull();
	});

	it('reads the pattern as unicode, and a pattern that does not compile matches nothing', async () => {
		expect((await matchExecOutcome([{ name: 'emoji', when: { match: '^.$' } }], { exitCode: 0, line: '😀' }, supplier))?.name).toBe('emoji');
		expect(await matchExecOutcome([{ name: 'broken', when: { match: '(' } }], { exitCode: 0, line: '(' }, supplier)).toBeNull();
	});
});

describe('[TC-PDFLOW-357] the edges of a command with outcomes', () => {
	const config = { outcomes: [{ name: 'stale', when: { exit: 2 } }, { name: 'busy', when: { exit: 3 } }] };

	it('takes an edge for an outcome the node declares and refuses one it does not', () => {
		expect(codes(flow(config, [['a', 'stale'], ['b', 'busy']]))).toEqual([]);
		expect(codes(flow(config, [['a', 'stale'], ['b', 'gone']]))).toEqual(['EDGE_BAD_CONDITION edges[4].when']);
		// An outcome that was removed leaves its edges refused, not silently dead.
		expect(codes(flow({}, [['a', 'stale']]))).toEqual(['EDGE_BAD_CONDITION edges[3].when']);
	});

	it('warns of an outcome no edge leaves, drawn or given by a default, and does not refuse it', () => {
		const open = parseWorkflow(flow(config, [['a', 'stale']]));
		expect(open.ok).toBe(true);
		if (!open.ok) return;
		expect(execOutcomeWarnings(open.definition)).toEqual([{ nodeId: 'check', outcome: 'busy' }]);
		const covered = parseWorkflow({ ...flow(config, [['a', 'stale']]), defaults: { kinds: { 'host.exec': { busy: 'b' } } } });
		expect(covered.ok).toBe(true);
		if (!covered.ok) return;
		expect(execOutcomeWarnings(covered.definition)).toEqual([]);
	});

	it('lets a node after the join read what the outcome set, and not a node that has not run', () => {
		const join = (template: string): Record<string, unknown> =>
			flow(
				{ outcomes: [{ name: 'stale', when: { exit: 2 }, set: { title: 'Stale' } }, { name: 'busy', when: { exit: 3 }, set: { title: 'Busy' } }] },
				[['a', 'stale'], ['b', 'busy']],
				[{ id: 'tell', type: 'notify', config: { title: template }, position: at }],
			);
		const joined = (template: string): Record<string, unknown> => {
			const raw = join(template) as { edges: unknown[] };
			raw.edges.push({ id: 'j1', from: 'a', to: 'tell', when: 'success' }, { id: 'j2', from: 'b', to: 'tell', when: 'success' });
			return raw;
		};
		expect(codes(joined('{{ nodes.check.output.outcome }}: {{ nodes.check.output.values.title }}'))).toEqual([]);
		expect(codes(joined('{{ nodes.tell.output.title }}'))).toEqual(['TEMPLATE_UNKNOWN_NODE nodes[4].config.title']);
	});

	it('is allowed in a clean-up and inside a repeat group', () => {
		const cleanup = {
			schema: WORKFLOW_SCHEMA,
			name: 'Cleanup',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'work', type: 'delay', config: { ms: 1_000 }, position: at },
				{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
				{ id: 'probe', type: 'host.exec', config: { hostId: '11111111-1111-4111-8111-111111111111', command: 'probe', outcomes: [{ name: 'dirty', when: { exit: 2 } }] }, position: at },
				{ id: 'fix', type: 'delay', config: { ms: 1_000 }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'work', when: 'success' },
				{ id: 'c1', from: 'clean', to: 'probe', when: 'success' },
				{ id: 'c2', from: 'probe', to: 'fix', when: 'dirty' },
			],
		};
		expect(codes(cleanup)).toEqual([]);
		const repeat = {
			schema: WORKFLOW_SCHEMA,
			name: 'Repeat',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'loop', type: 'repeat', config: { max: 3 }, position: at },
				{ id: 'probe', type: 'host.exec', group: 'loop', config: { hostId: '11111111-1111-4111-8111-111111111111', command: 'probe', outcomes: [{ name: 'again', when: { exit: 2 } }] }, position: at },
				{ id: 'tell', type: 'notify', config: { title: 'x' }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'loop', when: 'success' },
				{ id: 'e2', from: 'probe', to: 'loop', when: 'again' },
				{ id: 'e3', from: 'loop', to: 'tell', when: 'done' },
			],
		};
		expect(codes(repeat)).toEqual([]);
	});
});

describe('[TC-PDFLOW-365] a value may read the command\'s own result and nothing else of its own', () => {
	const own = (template: string): string[] =>
		issuesOf(flow({ outcomes: [{ name: 'stale', when: { exit: 2 }, set: { title: template } }] }, [['a', 'stale']]))
			.filter((issue) => issue.code.startsWith('TEMPLATE_'))
			.map((issue) => issue.code);
	it('takes the stdout, stderr and exit code of its own step, and refuses its other output and a later step', () => {
		expect(own('{{ nodes.check.output.stdout }}')).toEqual([]);
		expect(own('{{ nodes.check.output.exitCode }}')).toEqual([]);
		expect(own('{{ nodes.check.output.values.title }}')).toEqual(['TEMPLATE_UNKNOWN_NODE']);
		expect(own('{{ nodes.b.output.outcome }}')).toEqual(['TEMPLATE_UNKNOWN_NODE']);
	});
	it('lets no other field of the command read its own output', () => {
		expect(issuesOf(flow({ args: ['{{ nodes.check.output.stdout }}'] })).map((issue) => issue.code)).toContain('TEMPLATE_UNKNOWN_NODE');
	});
});

describe('[TC-PDFLOW-366] continuing from a command does not ask for the result the command is about to make', () => {
	it('reads the values of its own outcomes against the run it comes from, not against its own output', () => {
		const raw = flow({ outcomes: [{ name: 'stale', when: { exit: 2 }, set: { title: 'code {{ nodes.check.output.exitCode }}' } }] }, [['a', 'stale']]);
		const parsed = parseWorkflow(raw);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const steps = [
			{ nodeId: 'start', status: 'succeeded' },
			{ nodeId: 'a', status: 'succeeded' },
			{ nodeId: 'b', status: 'succeeded' },
		];
		expect(planRunContinue(parsed.definition, { steps, inputs: {}, trigger: null }, 'check')).toMatchObject({ ok: true });
	});
});

describe('[TC-PDFLOW-602] a trace knows a command step\'s outcomes as that step\'s branches', () => {
	const HOST = '11111111-1111-4111-8111-111111111111';
	const raw = {
		schema: WORKFLOW_SCHEMA,
		name: 'Outcomes',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'probe', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes: [{ name: 'stale', when: { exit: 2 } }, { name: 'ahead', when: { match: '^AHEAD' } }] }, position: at },
			{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
			{ id: 'b', type: 'notify', config: { title: 'b' }, position: at },
			{ id: 'c', type: 'notify', config: { title: 'c' }, position: at },
		],
		edges: [
			{ id: 'e0', from: 'start', to: 'probe', when: 'success' },
			{ id: 'e1', from: 'probe', to: 'a', when: 'stale' },
			{ id: 'e2', from: 'probe', to: 'b', when: 'ahead' },
			{ id: 'e3', from: 'probe', to: 'c', when: 'failure' },
		],
	};
	const parsed = parseWorkflow(raw);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	const definition = parsed.definition;
	const reached = (given: Array<{ nodeId: string; branch?: string; output?: Record<string, unknown> }>): string[] => traceWorkflow({ definition, given }).visits.map((visit) => visit.nodeId);

	it('follows the outcome it is given, and says it cannot tell when it is given none', () => {
		expect(reached([{ nodeId: 'probe', branch: 'stale' }])).toEqual(['start', 'probe', 'a']);
		expect(reached([{ nodeId: 'probe', branch: 'ahead' }])).toEqual(['start', 'probe', 'b']);
		expect(reached([{ nodeId: 'probe', branch: 'failure' }])).toEqual(['start', 'probe', 'c']);
		const none = traceWorkflow({ definition });
		expect(none.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'probe' });
		expect(none.visits.map((visit) => visit.nodeId)).toEqual(['start', 'probe']);
	});

	it('takes the outcome a given output names, and does not guess one from an exit code or a line', () => {
		expect(reached([{ nodeId: 'probe', output: { exitCode: 2, outcome: 'stale', values: {} } }])).toEqual(['start', 'probe', 'a']);
		// A pattern is never run by a trace: an exit code and a first line alone leave the branch undecided.
		const guessed = traceWorkflow({ definition, given: [{ nodeId: 'probe', output: { exitCode: 2, stdout: 'AHEAD', firstLine: 'AHEAD' } }] });
		expect(guessed.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'probe' });
	});

	it('accepts every declared outcome and failure as a given branch, and refuses any other', () => {
		for (const branch of ['stale', 'ahead', 'failure', 'success']) expect(givenBranchProblem(definition, [{ nodeId: 'probe', branch }]), branch).toBeNull();
		expect(givenBranchProblem(definition, [{ nodeId: 'probe', branch: 'nope' }])).toBe('probe (host.exec) has the branches success, failure, stale, ahead: it cannot take nope');
	});
});

describe('[TC-PDFLOW-605] a command whose outcome line sits on its repeat group is a choice for the trace as for a run', () => {
	const HOST = '11111111-1111-4111-8111-111111111111';
	const raw = {
		schema: WORKFLOW_SCHEMA,
		name: 'Group',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'loop', type: 'repeat', config: { max: 3 }, position: at },
			{ id: 'probe', type: 'host.exec', group: 'loop', config: { hostId: HOST, command: 'p', outcomes: [{ name: 'ready', when: { match: '^READY' } }] }, position: at },
			{ id: 'fine', type: 'notify', config: { title: 'fine' }, position: at },
			{ id: 'settled', type: 'notify', config: { title: 'settled' }, position: at },
		],
		edges: [
			{ id: 'e0', from: 'start', to: 'loop', when: 'success' },
			{ id: 'e1', from: 'probe', to: 'loop', when: 'success' },
			{ id: 'e2', from: 'loop', to: 'fine', when: 'ready' },
			{ id: 'e3', from: 'loop', to: 'settled', when: 'exhausted' },
		],
	};
	const parsed = parseWorkflow(raw);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	const definition = parsed.definition;

	it('says it cannot tell when nothing is given, and does not walk three assumed passes', () => {
		const traced = traceWorkflow({ definition });
		expect(traced.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'probe' });
		expect(traced.visits.filter((visit) => visit.nodeId === 'probe')).toHaveLength(1);
		expect(traced.visits.map((visit) => visit.nodeId)).not.toContain('settled');
	});

	it('follows a given outcome out of the group after one pass', () => {
		const traced = traceWorkflow({ definition, given: [{ nodeId: 'probe', output: { exitCode: 0, outcome: 'ready', values: {} } }] });
		expect(traced.visits.filter((visit) => visit.nodeId === 'probe')).toHaveLength(1);
		expect(traced.visits.map((visit) => visit.nodeId)).toContain('fine');
		expect(traced.visits.map((visit) => visit.nodeId)).not.toContain('settled');
	});
});

describe('[TC-PDFLOW-606] a given output names an outcome the step declares, or nothing', () => {
	const HOST = '11111111-1111-4111-8111-111111111111';
	const raw = {
		schema: WORKFLOW_SCHEMA,
		name: 'Names',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'probe', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes: [{ name: 'stale', when: { exit: 2 } }] }, position: at },
			{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
		],
		edges: [{ id: 'e0', from: 'start', to: 'probe', when: 'success' }, { id: 'e1', from: 'probe', to: 'a', when: 'stale' }],
	};
	const parsed = parseWorkflow(raw);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));

	it('does not follow a name the step does not declare, nor one with no line', () => {
		for (const output of [{ exitCode: 2, outcome: 'ghost' }, { exitCode: 2, outcome: 'success' }, { exitCode: 2, outcome: 'stale', unconnected: true }]) {
			const traced = traceWorkflow({ definition: parsed.definition, given: [{ nodeId: 'probe', output }] });
			expect(traced.end, JSON.stringify(output)).toMatchObject({ kind: 'cannot-tell', nodeId: 'probe' });
		}
	});
});

describe('[TC-PDFLOW-607] success is not a given branch where an outcome takes every exit 0', () => {
	const HOST = '11111111-1111-4111-8111-111111111111';
	const make = (outcomes: Record<string, unknown>[]) => {
		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Zero',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'probe', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes }, position: at },
				{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
			],
			edges: [{ id: 'e0', from: 'start', to: 'probe', when: 'success' }, { id: 'e1', from: 'probe', to: 'a', when: 'zero' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		return parsed.definition;
	};

	it('refuses it when a connected outcome fits every exit 0, and accepts it when one can still fall through', () => {
		expect(givenBranchProblem(make([{ name: 'zero', when: { exit: [0, 3] } }]), [{ nodeId: 'probe', branch: 'success' }])).toBe('probe (host.exec) cannot take success: its outcome zero takes every exit 0');
		expect(givenBranchProblem(make([{ name: 'zero', when: { exit: 0, match: '^X' } }]), [{ nodeId: 'probe', branch: 'success' }])).toBeNull();
		expect(givenBranchProblem(make([{ name: 'zero', when: { exit: 3 } }]), [{ nodeId: 'probe', branch: 'success' }])).toBeNull();
	});
});

describe('[TC-PDFLOW-608] success stays a given branch when an earlier outcome with no line can take exit 0', () => {
	const HOST = '11111111-1111-4111-8111-111111111111';
	const make = (outcomes: Record<string, unknown>[]) => {
		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Order',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'probe', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes }, position: at },
				{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
			],
			edges: [{ id: 'e0', from: 'start', to: 'probe', when: 'success' }, { id: 'e1', from: 'probe', to: 'a', when: 'zero' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		return parsed.definition;
	};
	const success = [{ nodeId: 'probe', branch: 'success' }];

	it('accepts it behind an unconnected earlier outcome, and still refuses the shapes TC-PDFLOW-607 refuses', () => {
		expect(givenBranchProblem(make([{ name: 'early', when: { match: '^X' } }, { name: 'zero', when: { exit: 0 } }]), success)).toBeNull();
		expect(givenBranchProblem(make([{ name: 'early', when: { exit: 0 } }, { name: 'zero', when: { exit: [0, 1] } }]), success)).toBeNull();
		expect(givenBranchProblem(make([{ name: 'zero', when: { exit: [0, 3] } }]), success)).toBe('probe (host.exec) cannot take success: its outcome zero takes every exit 0');
		expect(givenBranchProblem(make([{ name: 'early', when: { exit: 3 } }, { name: 'zero', when: { exit: 0 } }]), success)).toBe('probe (host.exec) cannot take success: its outcome zero takes every exit 0');
	});
});
