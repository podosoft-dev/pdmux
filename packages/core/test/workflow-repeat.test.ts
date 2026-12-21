import { describe, expect, it } from 'vitest';
import {
	ancestorsOf,
	continueCarriesStep,
	edgeConditions,
	effectiveEdges,
	parseWorkflow,
	planRunContinue,
	renderTemplate,
	repeatFrontier,
	workflowFrontier,
	WORKFLOW_LIMITS,
	WORKFLOW_SCHEMA,
	type ContinueSourceStep,
	type StepState,
	type WorkflowDefinition,
	type WorkflowIssue,
} from '../src/index.js';

const at = { x: 0, y: 0 };

type Raw = Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };

/**
 * The worked example: a plan is written and reviewed up to three times, then the run goes on
 * (`done`) or hands over (`exhausted`).
 *
 *   start → pick → review ─(done)→ build
 *                         └(exhausted)→ person
 *   review: plan → wait → check ─(revise)→ again
 */
function reviewFlow(extra: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[]; defaults?: unknown; max?: unknown } = {}): Raw {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Plan review',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'review', type: 'repeat', config: extra.max === undefined ? { max: 3 } : { max: extra.max }, position: at },
			{ id: 'plan', type: 'agent.prompt', group: 'review', config: { text: 'Plan, pass {{ repeat.review.pass }} of {{ repeat.review.max }}. {{ nodes.check.output.comment }}' }, position: at },
			{ id: 'wait', type: 'agent.wait', group: 'review', config: {}, position: at },
			{
				id: 'check',
				type: 'approval',
				group: 'review',
				config: { title: 'Is the plan good?', options: [{ id: 'approve', label: 'Approve' }, { id: 'revise', label: 'Revise' }] },
				position: at,
			},
			{ id: 'build', type: 'agent.prompt', config: { text: 'Carry out the plan: {{ nodes.wait.output.ask }}' }, position: at },
			{ id: 'person', type: 'handoff', config: { message: 'Three plans were turned down' }, position: at },
			...(extra.nodes ?? []),
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'review', when: 'success' },
			{ id: 'e3', from: 'plan', to: 'wait', when: 'success' },
			{ id: 'e4', from: 'wait', to: 'check', when: 'success' },
			{ id: 'e5', from: 'check', to: 'review', when: 'revise' },
			{ id: 'e6', from: 'review', to: 'build', when: 'done' },
			{ id: 'e7', from: 'review', to: 'person', when: 'exhausted' },
			...(extra.edges ?? []),
		],
		...(extra.defaults === undefined ? {} : { defaults: extra.defaults }),
	};
}

function parsed(raw: Raw): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

function issuesOf(raw: Raw): WorkflowIssue[] {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues;
}

function codes(raw: Raw): string[] {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues.map((issue) => issue.code);
}

const states = (entries: Record<string, StepState>): Map<string, StepState> => new Map(Object.entries(entries));
const done: StepState = { phase: 'succeeded' };

describe('[TC-PDFLOW-101] a repeat group is a frame of steps with one entry and no edge across it', () => {
	it('reads the worked example, and the group offers the branches its steps may leave to it', () => {
		const definition = parsed(reviewFlow());
		expect(definition.nodes.find((node) => node.id === 'plan')?.group).toBe('review');
		const review = definition.nodes.find((node) => node.id === 'review');
		expect(review && edgeConditions(review, definition)).toEqual(['success', 'failure', 'done', 'exhausted', 'idle', 'waiting', 'interrupted', 'intervened', 'approve', 'revise']);
		// Without the graph only its own branches.
		expect(review && edgeConditions(review)).toEqual(['success', 'failure', 'done', 'exhausted']);
	});

	it('refuses an edge across the frame, either way, and a default into it', () => {
		expect(codes(reviewFlow({ edges: [{ id: 'x1', from: 'pick', to: 'plan', when: 'success' }] }))).toContain('REPEAT_CROSSES_BORDER');
		expect(codes(reviewFlow({ edges: [{ id: 'x1', from: 'check', to: 'build', when: 'approve' }] }))).toContain('REPEAT_CROSSES_BORDER');
		expect(codes(reviewFlow({ edges: [{ id: 'x1', from: 'review', to: 'plan', when: 'failure' }] }))).toContain('REPEAT_CROSSES_BORDER');
		expect(codes(reviewFlow({ defaults: { any: { failure: 'wait' } } }))).toContain('REPEAT_CROSSES_BORDER');
	});

	it('refuses a group inside a group, in the clean-up, empty, or with two entries', () => {
		const nested = reviewFlow({ nodes: [{ id: 'inner', type: 'repeat', group: 'review', config: { max: 2 }, position: at }] });
		expect(codes(nested)).toContain('REPEAT_NESTED');
		// A frame has no time limit or retry of its own: its steps do.
		const limited = reviewFlow({ nodes: [{ id: 'timed', type: 'repeat', config: { max: 2 }, timeoutMs: 60_000, position: at }, { id: 'tick', type: 'delay', group: 'timed', config: { ms: 1_000 }, position: at }], edges: [{ id: 'x1', from: 'review', to: 'timed', when: 'done' }] });
		expect(issuesOf(limited).find((issue) => issue.nodeId === 'timed')).toMatchObject({ code: 'FIELD_INVALID', message: expect.stringContaining('no timeout, retry or onError') });
		const cleanup = reviewFlow({
			nodes: [
				{ id: 'tidy', type: 'cleanup.start', config: {}, position: at },
				{ id: 'again', type: 'repeat', config: { max: 2 }, position: at },
				{ id: 'note', type: 'notify', group: 'again', config: { title: 'Tidy' }, position: at },
			],
			edges: [{ id: 'x1', from: 'tidy', to: 'again', when: 'success' }],
		});
		expect(codes(cleanup)).toContain('REPEAT_IN_CLEANUP');
		expect(codes(cleanup)).not.toContain('CLEANUP_KIND');
		const empty = reviewFlow({ nodes: [{ id: 'hollow', type: 'repeat', config: { max: 2 }, position: at }], edges: [{ id: 'x1', from: 'review', to: 'hollow', when: 'done' }] });
		expect(codes(empty)).toContain('REPEAT_EMPTY');
		const twoEntries = reviewFlow({ nodes: [{ id: 'side', type: 'notify', group: 'review', config: { title: 'Side' }, position: at }] });
		expect(codes(twoEntries)).toContain('REPEAT_ENTRY');
		expect(codes(reviewFlow({ nodes: [{ id: 'x', type: 'notify', group: 'nowhere', config: { title: 'x' }, position: at }] }))).toContain('REPEAT_UNKNOWN_GROUP');
		expect(codes(reviewFlow({ nodes: [{ id: 'x', type: 'notify', group: 'pick', config: { title: 'x' }, position: at }] }))).toContain('REPEAT_UNKNOWN_GROUP');
	});

	it('takes 1 to 10 passes, a whole number, and nothing else', () => {
		expect(codes(reviewFlow({ max: 0 }))).toContain('FIELD_INVALID');
		expect(codes(reviewFlow({ max: 11 }))).toContain('FIELD_INVALID');
		expect(codes(reviewFlow({ max: 2.5 }))).toContain('FIELD_INVALID');
		expect(codes(reviewFlow({ max: 10 }))).toEqual([]);
		const missing = reviewFlow();
		const review = missing.nodes.find((node) => node.id === 'review');
		if (review) review.config = {};
		expect(codes(missing)).toContain('FIELD_REQUIRED');
	});

	it('lets "again" be the only way back: any other loop is a cycle', () => {
		expect(codes(reviewFlow())).toEqual([]);
		expect(codes(reviewFlow({ edges: [{ id: 'x1', from: 'check', to: 'plan', when: 'approve' }] }))).toContain('CYCLE');
		expect(codes(reviewFlow({ edges: [{ id: 'x1', from: 'build', to: 'review', when: 'success' }] }))).toContain('CYCLE');
	});

	it('counts the steps inside toward the node limit', () => {
		const many = reviewFlow({ nodes: Array.from({ length: WORKFLOW_LIMITS.nodes - 7 }, (_, index) => ({ id: `n${index}`, type: 'notify', group: 'review', config: { title: 'n' }, position: at })) });
		expect(many.nodes).toHaveLength(WORKFLOW_LIMITS.nodes + 1);
		expect(codes(many)).toContain('TOO_MANY_NODES');
	});

	it('lets a step inside read any step of its group and the pass, and a step after it read them all', () => {
		expect(codes(reviewFlow())).toEqual([]);
		const before = reviewFlow({ nodes: [{ id: 'early', type: 'notify', config: { title: '{{ nodes.check.output.option }}' }, position: at }], edges: [{ id: 'x1', from: 'pick', to: 'early', when: 'success' }] });
		expect(codes(before)).toContain('TEMPLATE_UNKNOWN_NODE');
		const passEarly = reviewFlow({ nodes: [{ id: 'early', type: 'notify', config: { title: 'Pass {{ repeat.review.pass }}' }, position: at }], edges: [{ id: 'x1', from: 'pick', to: 'early', when: 'success' }] });
		expect(codes(passEarly)).toContain('TEMPLATE_UNKNOWN_REPEAT');
		const passAfter = reviewFlow({ nodes: [{ id: 'late', type: 'notify', config: { title: 'Took {{ repeat.review.pass }} of {{ repeat.review.max }}' }, position: at }], edges: [{ id: 'x1', from: 'review', to: 'late', when: 'success' }] });
		expect(codes(passAfter)).toEqual([]);
		const wrongKey = reviewFlow({ nodes: [{ id: 'late', type: 'notify', config: { title: '{{ repeat.review.count }}' }, position: at }], edges: [{ id: 'x1', from: 'review', to: 'late', when: 'success' }] });
		expect(codes(wrongKey)).toContain('TEMPLATE_SYNTAX');
		const definition = parsed(reviewFlow());
		expect([...ancestorsOf(definition, 'build')].sort()).toEqual(['check', 'pick', 'plan', 'review', 'start', 'wait']);
		expect([...ancestorsOf(definition, 'wait')].sort()).toEqual(['pick', 'plan', 'review', 'start']);
	});

	it('gives the steps inside no default branch: the group takes the defaults', () => {
		const definition = parsed(reviewFlow({ nodes: [{ id: 'alarm', type: 'notify', config: { title: 'Alarm' }, position: at }], defaults: { any: { failure: 'person', waiting: 'alarm' } } }));
		const inherited = effectiveEdges(definition).filter((edge) => edge.id.startsWith('default:'));
		expect(inherited.map((edge) => `${edge.from}:${edge.when}>${edge.to}`).sort()).toEqual(['alarm:failure>person', 'build:failure>person', 'pick:failure>person', 'review:failure>person', 'review:waiting>alarm']);
	});
});

describe('[TC-PDFLOW-102] a pass runs its steps; "again", the last pass and what is left unhandled end it', () => {
	const definition = parsed(reviewFlow());
	const pass = (entries: Record<string, StepState>, number = 1, graph = definition) => repeatFrontier(graph, 'review', states(entries), number, 3);

	it('leaves the steps inside out of the run frontier: the group is one node under way', () => {
		expect(workflowFrontier(definition, states({ start: done, pick: done })).ready).toEqual(['review']);
		const under = workflowFrontier(definition, states({ start: done, pick: done, review: { phase: 'active' }, plan: done, wait: done }));
		expect(under).toMatchObject({ ready: [], complete: false });
		expect(workflowFrontier(definition, states({ start: done, pick: done, review: { phase: 'succeeded', branch: 'done' } })).ready).toEqual(['build']);
		expect(workflowFrontier(definition, states({ start: done, pick: done, review: { phase: 'succeeded', branch: 'exhausted' } })).ready).toEqual(['person']);
	});

	it('starts each pass at its entry and walks the steps inside', () => {
		expect(pass({})).toEqual({ ready: ['plan'], dead: [], end: null });
		expect(pass({ plan: done })).toEqual({ ready: ['wait'], dead: [], end: null });
		expect(pass({ plan: done, wait: { phase: 'succeeded', branch: 'idle' } })).toEqual({ ready: ['check'], dead: [], end: null });
		expect(pass({ plan: done, wait: done, check: { phase: 'active' } }).end).toBeNull();
	});

	it('goes again while passes remain, and ends exhausted at the last', () => {
		const revise = { plan: done, wait: done, check: { phase: 'succeeded', branch: 'revise' } } as const;
		expect(pass(revise, 1).end).toEqual({ kind: 'again' });
		expect(pass(revise, 2).end).toEqual({ kind: 'again' });
		expect(pass(revise, 3).end).toEqual({ kind: 'succeeded', branch: 'exhausted' });
		expect(pass({ plan: done, wait: done, check: { phase: 'succeeded', branch: 'approve' } }).end).toEqual({ kind: 'succeeded', branch: 'done' });
	});

	it('hands a failure nothing inside follows to the group, and a branch the group has an edge for', () => {
		expect(pass({ plan: { phase: 'failed' } }).end).toEqual({ kind: 'failed', nodeId: 'plan' });
		// No edge for `waiting` anywhere: it goes on along success, as at the top level.
		expect(pass({ plan: done, wait: { phase: 'succeeded', branch: 'waiting' } })).toEqual({ ready: ['check'], dead: [], end: null });
		// A default for `waiting` gives the group that edge: the pass ends and the group takes it.
		const withDefault = parsed(reviewFlow({ nodes: [{ id: 'alarm', type: 'notify', config: { title: 'Alarm' }, position: at }], defaults: { any: { waiting: 'alarm' } } }));
		expect(pass({ plan: done, wait: { phase: 'succeeded', branch: 'waiting' } }, 1, withDefault)).toEqual({ ready: [], dead: ['check'], end: { kind: 'succeeded', branch: 'waiting' } });
		// The step's own edge inside wins over the group's.
		const own = parsed(reviewFlow({ nodes: [{ id: 'nudge', type: 'notify', group: 'review', config: { title: 'Nudge' }, position: at }, { id: 'alarm', type: 'notify', config: { title: 'Alarm' }, position: at }], edges: [{ id: 'x1', from: 'wait', to: 'nudge', when: 'waiting' }], defaults: { any: { waiting: 'alarm' } } }));
		expect(pass({ plan: done, wait: { phase: 'succeeded', branch: 'waiting' } }, 1, own)).toEqual({ ready: ['nudge'], dead: ['check'], end: null });
	});

	it('starts nothing more once a pass has an end, and lets what is under way finish', () => {
		const forked = parsed(
			reviewFlow({
				nodes: [{ id: 'log', type: 'notify', group: 'review', config: { title: 'Log' }, position: at }, { id: 'after', type: 'notify', group: 'review', config: { title: 'After' }, position: at }],
				edges: [
					{ id: 'x1', from: 'plan', to: 'log', when: 'success' },
					{ id: 'x2', from: 'log', to: 'after', when: 'success' },
				],
			}),
		);
		const revise = { plan: done, wait: done, check: { phase: 'succeeded', branch: 'revise' } } as const;
		expect(pass({ ...revise, log: { phase: 'active' } }, 1, forked)).toEqual({ ready: [], dead: [], end: null });
		expect(pass({ ...revise, log: done }, 1, forked)).toEqual({ ready: [], dead: [], end: { kind: 'again' } });
	});
});

describe('[TC-PDFLOW-103] continuing from a step inside a group restarts its pass', () => {
	const definition = parsed(reviewFlow());
	const pick: ContinueSourceStep = { nodeId: 'pick', status: 'succeeded', output: { hostId: 'h1', sessionKey: 's1', leaseId: 'l1', sessionName: 'one' } };
	const run = (steps: ContinueSourceStep[]) => ({ steps, inputs: {}, trigger: null });
	// Two passes: the first revised, the second failed at the plan.
	const failed: ContinueSourceStep[] = [
		{ nodeId: 'start', status: 'succeeded' },
		pick,
		{ nodeId: 'review', status: 'failed', output: { pass: 2, max: 3 } },
		{ nodeId: 'plan', status: 'succeeded', pass: 1 },
		{ nodeId: 'wait', status: 'succeeded', pass: 1 },
		{ nodeId: 'check', status: 'succeeded', branch: 'revise', output: { option: 'revise', comment: 'Smaller' }, pass: 1 },
		{ nodeId: 'plan', status: 'failed', pass: 2 },
	];

	it('keeps the passes before, runs the group from its entry and counts on from the same pass', () => {
		const plan = planRunContinue(definition, run(failed), 'wait');
		expect(plan).toMatchObject({ ok: true, carried: ['pick', 'plan', 'wait', 'check'], passes: { review: 1 }, confirm: true, sessionNode: 'pick' });
		expect(plan.ok && plan.runs).toEqual(['review', 'plan', 'wait', 'check', 'build', 'person']);
		if (!plan.ok) return;
		expect(failed.filter((step) => continueCarriesStep(definition, plan, step)).map((step) => `${step.nodeId}@${step.pass ?? 0}`)).toEqual(['pick@0', 'plan@1', 'wait@1', 'check@1']);
	});

	it('carries the whole group when the new run starts after it, and none of it from the group itself', () => {
		const finished: ContinueSourceStep[] = [
			...failed.slice(0, 2),
			{ nodeId: 'review', status: 'succeeded', branch: 'done', output: { pass: 2, max: 3 } },
			...failed.slice(3, 6),
			{ nodeId: 'plan', status: 'succeeded', pass: 2 },
			{ nodeId: 'wait', status: 'succeeded', pass: 2, output: { ask: 'The plan' } },
			{ nodeId: 'check', status: 'succeeded', branch: 'approve', pass: 2 },
			{ nodeId: 'build', status: 'failed' },
		];
		expect(planRunContinue(definition, run(finished), 'build')).toMatchObject({ ok: true, carried: ['pick', 'review', 'plan', 'wait', 'check'], runs: ['build'], passes: { review: 2 } });
		expect(planRunContinue(definition, run(finished), 'review')).toMatchObject({ ok: true, carried: ['pick'], passes: {} });
	});

	it('fills the pass, and reads a step of the group that has not run yet as empty', () => {
		const rendered = renderTemplate('{{ repeat.review.pass }} of {{ repeat.review.max }}', { inputs: {}, trigger: {}, nodes: {}, repeat: { review: { pass: 2, max: 3 } } });
		expect(rendered).toEqual({ ok: true, value: '2 of 3', emptyParts: 0 });
		const text = 'Plan. {{ nodes.check.output.comment }}';
		expect(renderTemplate(text, { inputs: {}, trigger: {}, nodes: {}, loose: ['plan', 'wait', 'check'] })).toEqual({ ok: true, value: 'Plan. ', emptyParts: 1 });
		expect(renderTemplate(text, { inputs: {}, trigger: {}, nodes: {} })).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		expect(renderTemplate('{{ nodes.pick.output.x }}', { inputs: {}, trigger: {}, nodes: {}, loose: ['check'] })).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
	});
});
