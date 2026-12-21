import { describe, expect, it } from 'vitest';
import {
	CALLER_LIMITS,
	inspectCaller,
	jsonBytes,
	stepFailureMessage,
	compareCondition,
	evaluateCondition,
	fieldOf,
	parseWorkflow,
	renderNodeFields,
	traceWorkflow,
	TRACE_LIMITS,
	WORKFLOW_SCHEMA,
	cleanupEntryOutput,
	givenBranchProblem,
	type TracePastStep,
	type TraceRequest,
	type TraceVisit,
	type WorkflowDefinition,
} from '../src/index.js';

const at = { x: 0, y: 0 };
const BUILD = '11111111-1111-4111-8111-111111111111';
const PROD = '22222222-2222-4222-8222-222222222222';

type Raw = Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };

function parsed(raw: Raw): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

function edge(from: string, to: string, when = 'success', id = `${from}-${when}-${to}`): Record<string, unknown> {
	return { id, from, to, when };
}

/**
 * A release in two versions. Version 1 deploys after the tests pass; version 2 adds a branch for a rare case
 * (the tests failed twice and a person is asked), and the deploy reads the build's URL.
 *
 *   start → tests ─(success)→ lock → deploy → tell
 *                  └(failure)→ ask ─(retry)→ deploy
 */
function release(version: 1 | 2): Raw {
	const nodes: Record<string, unknown>[] = [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'tests', type: 'host.exec', config: { hostId: BUILD, command: 'make', args: ['test', '{{ inputs.target }}'], cwd: '/srv/{{ inputs.target }}' }, position: at },
		{ id: 'lock', type: 'http.request', config: { connection: 'deploy-api', method: 'POST', path: '/locks/{{ inputs.target }}', body: { owner: '{{ nodes.tests.output.stdout }}' } }, position: at },
		{ id: 'deploy', type: 'host.exec', config: { hostId: PROD, command: 'deploy', args: ['--url', '{{ nodes.build.output.url }}'] }, position: at },
		{ id: 'tell', type: 'notify', config: { title: 'Deployed {{ inputs.target }}', message: 'by {{ nodes.deploy.output.stdout }}' }, position: at },
	];
	const edges: Record<string, unknown>[] = [edge('start', 'tests'), edge('tests', 'lock'), edge('lock', 'deploy'), edge('deploy', 'tell')];
	if (version === 1) {
		nodes.push({ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make', args: ['build'] }, position: at });
		edges.splice(0, edges.length, edge('start', 'build'), edge('build', 'tests'), edge('tests', 'lock'), edge('lock', 'deploy'), edge('deploy', 'tell'));
	} else {
		nodes.push({ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make', args: ['build'] }, position: at });
		nodes.push({ id: 'ask', type: 'approval', config: { title: 'Tests failed on {{ inputs.target }}', message: 'Retry?', options: [{ id: 'retry', label: 'Retry' }, { id: 'stop', label: 'Stop' }] }, position: at });
		edges.splice(0, edges.length, edge('start', 'build'), edge('build', 'tests'), edge('tests', 'lock'), edge('tests', 'ask', 'failure'), edge('ask', 'deploy', 'retry'), edge('lock', 'deploy'), edge('deploy', 'tell'));
	}
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Release',
		inputs: [{ key: 'target', label: 'Target', type: 'string', required: true, default: 'web' }],
		nodes,
		edges,
	};
}

const step = (nodeId: string, status: string, output: Record<string, unknown> | null, branch: string | null = null, pass = 0): TracePastStep => ({ nodeId, pass, status, branch, output });

const lastNight: TracePastStep[] = [
	step('start', 'succeeded', { type: 'trigger.manual' }),
	step('build', 'succeeded', { exitCode: 0, stdout: 'built', url: 'https://builds.example/42' }),
	step('tests', 'succeeded', { exitCode: 0, stdout: 'tester-7' }),
	step('lock', 'succeeded', { status: 200 }),
	step('deploy', 'succeeded', { exitCode: 0, stdout: 'ok' }),
];

function visitOf(visits: readonly TraceVisit[], nodeId: string, pass = 0): TraceVisit {
	const found = visits.find((visit) => visit.nodeId === nodeId && visit.pass === pass);
	if (!found) throw new Error(`no visit of ${nodeId} in pass ${pass}`);
	return found;
}

const sent = (visit: TraceVisit, field: string): string | undefined => visit.inputs.find((input) => input.field === field)?.value;

describe('[TC-PDFLOW-389] a past run of an older version is replayed into a newer one that has one more branch', () => {
	it('shows the branch each node takes and the exact text each would send', () => {
		// Version 1 ran last night. Version 2 added `ask` on a failed test; every step of last night succeeded.
		const result = traceWorkflow({ definition: parsed(release(2)), past: lastNight, inputs: { target: 'web' } });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'build', 'tests', 'lock', 'deploy', 'tell']);
		expect(result.visits.map((visit) => visit.source)).toEqual(['past-run', 'past-run', 'past-run', 'past-run', 'past-run', 'assumed']);
		const tests = visitOf(result.visits, 'tests');
		expect(sent(tests, 'args.0')).toBe('test');
		expect(sent(tests, 'args.1')).toBe('web');
		expect(sent(tests, 'cwd')).toBe('/srv/web');
		expect(sent(tests, 'command')).toBe('make');
		// The new branch is not taken: the tests passed last night.
		expect(result.visits.find((visit) => visit.nodeId === 'ask')).toBeUndefined();
		expect(sent(visitOf(result.visits, 'deploy'), 'args.1')).toBe('https://builds.example/42');
		expect(sent(visitOf(result.visits, 'tell'), 'title')).toBe('Deployed web');
		expect(sent(visitOf(result.visits, 'tell'), 'message')).toBe('by ok');
		expect(result.unfilled).toEqual([]);
		expect(result.end.kind).toBe('succeeded');
	});

	it('takes the new branch when the replayed tests failed, and asks with the filled-in words', () => {
		const failed = lastNight.map((item) => (item.nodeId === 'tests' ? step('tests', 'failed', { exitCode: 2, stdout: 'tester-7' }) : item));
		const result = traceWorkflow({ definition: parsed(release(2)), past: failed, given: [{ nodeId: 'ask', branch: 'retry' }] });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'build', 'tests', 'ask', 'deploy', 'tell']);
		const ask = visitOf(result.visits, 'ask');
		expect(ask.source).toBe('given');
		expect(ask.branch).toBe('retry');
		expect(sent(ask, 'title')).toBe('Tests failed on web');
		expect(result.followed.edges).toContain('tests-failure-ask');
		expect(result.followed.edges).not.toContain('tests-success-lock');
	});
});

describe('[TC-PDFLOW-390] a template that names a value the trace was not given is marked, and the walk goes on', () => {
	it('lists every one of them, fills the rest and does not turn it into a failure', () => {
		const raw = release(2);
		const result = traceWorkflow({ definition: parsed(raw), past: lastNight.filter((item) => item.nodeId !== 'build'), inputs: { target: 'web' } });
		// `build` was not matched: its output is assumed and empty, so the deploy cannot read its url.
		const deploy = visitOf(result.visits, 'deploy');
		// ⚠ Not given is not failed: a real run may have the value. The step is marked and the walk goes on.
		expect(deploy.status).toBe('succeeded');
		expect(deploy.code).toBeNull();
		expect(deploy.unfilled).toEqual([{ field: 'args.1', expression: '{{ nodes.build.output.url }}', code: 'TEMPLATE_MISSING', message: 'Nothing at nodes.build.output.url', fails: false }]);
		expect(sent(deploy, 'args.1')).toBe('{{ nodes.build.output.url }}');
		expect(result.unfilled.filter((item) => item.nodeId === 'deploy')).toEqual([expect.objectContaining({ nodeId: 'deploy', field: 'args.1', expression: '{{ nodes.build.output.url }}' })]);
		expect(result.end.kind).toBe('succeeded');
		expect(result.cleanup).toBe('none');
	});

	it('lists several in one text and in a request body, once each', () => {
		const raw = release(1);
		const lockNode = raw.nodes.find((node) => node.id === 'lock');
		const lockBody = lockNode?.config as Record<string, unknown> | undefined;
		const tell = raw.nodes.find((node) => node.id === 'tell');
		if (tell) tell.config = { title: 'x', message: '{{ nodes.tests.output.stdout }} and {{ nodes.tests.output.stderr }} {{ nodes.tests.output.stdout }}' };
		const result = traceWorkflow({ definition: parsed(raw), past: lastNight.filter((item) => item.nodeId !== 'tests') });
		// The lock is the first to need what `tests` never said: it fails, with its body as far as it could be filled.
		const lock = visitOf(result.visits, 'lock');
		expect(lock.unfilled.map((item) => item.expression)).toEqual(['{{ nodes.tests.output.stdout }}']);
		expect(sent(lock, 'body')).toBe('{"owner":"{{ nodes.tests.output.stdout }}"}');
		// Without that need, the text names two things once each.
		if (lockBody) lockBody.body = { owner: 'ci' };
		const again = traceWorkflow({ definition: parsed(raw), past: lastNight.filter((item) => item.nodeId !== 'tests') });
		expect(visitOf(again.visits, 'tell').unfilled.map((item) => item.expression)).toEqual(['{{ nodes.tests.output.stdout }}', '{{ nodes.tests.output.stderr }}']);
	});
});

describe('[TC-PDFLOW-391] a node without an output is assumed to end the ordinary way, and a choice is never made for it', () => {
	const waitFlow = (named: boolean): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Wait',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'wait', type: 'agent.wait', config: {}, position: at },
			{ id: 'done', type: 'notify', config: { title: 'idle {{ nodes.wait.output.state }}' }, position: at },
			...(named ? [{ id: 'ask', type: 'notify', config: { title: 'waiting' }, position: at }] : []),
		],
		edges: named ? [edge('start', 'pick'), edge('pick', 'wait'), edge('wait', 'done', 'idle'), edge('wait', 'ask', 'waiting')] : [edge('start', 'pick'), edge('pick', 'wait'), edge('wait', 'done')],
	});

	it('stops that path as "cannot tell" at a step with named branches and no answer, naming it', () => {
		const result = traceWorkflow({ definition: parsed(waitFlow(true)) });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'pick', 'wait']);
		expect(visitOf(result.visits, 'wait')).toMatchObject({ source: 'assumed', branch: null, output: {}, edges: [] });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'wait', code: 'ANSWER_NEEDED' });
		expect(result.undecided).toEqual([{ nodeId: 'wait', pass: 0, code: 'ANSWER_NEEDED' }]);
		const chosen = traceWorkflow({ definition: parsed(waitFlow(true)), given: [{ nodeId: 'wait', branch: 'waiting' }] });
		expect(chosen.visits.map((visit) => visit.nodeId)).toEqual(['start', 'pick', 'wait', 'ask']);
		expect(visitOf(chosen.visits, 'wait').source).toBe('given');
	});

	it('goes on past a step nothing branches after, with its output empty, and says the run would succeed if every step ends the ordinary way', () => {
		const result = traceWorkflow({ definition: parsed(waitFlow(false)) });
		expect(visitOf(result.visits, 'wait')).toMatchObject({ source: 'assumed', output: {} });
		expect(visitOf(result.visits, 'done').unfilled[0]?.expression).toBe('{{ nodes.wait.output.state }}');
		expect(result.end.kind).toBe('succeeded');
		expect(result.undecided).toEqual([]);
	});
});

/**
 *   start → review[ plan → wait → check ─(revise)→ again ] ─(done)→ build ; ─(exhausted)→ person
 */
function reviewFlow(max = 3): Raw {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Plan review',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'review', type: 'repeat', config: { max }, position: at },
			{ id: 'plan', type: 'agent.prompt', group: 'review', config: { text: 'Plan, pass {{ repeat.review.pass }} of {{ repeat.review.max }}. {{ nodes.check.output.comment }}' }, position: at },
			{ id: 'wait', type: 'agent.wait', group: 'review', config: {}, position: at },
			{
				id: 'check',
				type: 'approval',
				group: 'review',
				config: { title: 'Is the plan good?', options: [{ id: 'approve', label: 'Approve' }, { id: 'revise', label: 'Revise' }] },
				position: at,
			},
			{ id: 'build', type: 'notify', config: { title: 'built after {{ nodes.review.output.pass }}' }, position: at },
			{ id: 'person', type: 'handoff', config: { message: 'turned down {{ nodes.review.output.pass }} times' }, position: at },
		],
		edges: [
			edge('start', 'pick'),
			edge('pick', 'review'),
			edge('plan', 'wait'),
			edge('wait', 'check'),
			edge('check', 'review', 'revise'),
			edge('review', 'build', 'done'),
			edge('review', 'person', 'exhausted'),
		],
	};
}

describe('[TC-PDFLOW-392] a repeat of three passes is traced pass by pass and matched by pass', () => {
	it('reads each pass\'s output from the past run and shows the text of each pass', () => {
		const past: TracePastStep[] = [
			step('check', 'succeeded', { decision: 'revise', comment: 'too long' }, 'revise', 1),
			step('check', 'succeeded', { decision: 'revise', comment: 'still wrong' }, 'revise', 2),
			step('check', 'succeeded', { decision: 'approve', comment: 'ok' }, 'approve', 3),
		];
		const result = traceWorkflow({ definition: parsed(reviewFlow()), past });
		const plans = result.visits.filter((visit) => visit.nodeId === 'plan');
		expect(plans.map((visit) => visit.pass)).toEqual([1, 2, 3]);
		expect(plans.map((visit) => sent(visit, 'text'))).toEqual([
			// The first pass has not met `check` yet: a step inside a group reads it as empty, as the run does.
			'Plan, pass 1 of 3. ',
			'Plan, pass 2 of 3. too long',
			'Plan, pass 3 of 3. still wrong',
		]);
		expect(result.visits.filter((visit) => visit.nodeId === 'check').map((visit) => [visit.pass, visit.source, visit.branch])).toEqual([
			[1, 'past-run', 'revise'],
			[2, 'past-run', 'revise'],
			[3, 'past-run', 'approve'],
		]);
		const frame = visitOf(result.visits, 'review');
		expect(frame.branch).toBe('done');
		expect(frame.output).toEqual({ pass: 3, max: 3 });
		expect(sent(visitOf(result.visits, 'build'), 'title')).toBe('built after 3');
		expect(result.end.kind).toBe('succeeded');
	});

	it('exhausts after the last pass and hands over when every pass is revised', () => {
		const result = traceWorkflow({ definition: parsed(reviewFlow()), given: [{ nodeId: 'check', branch: 'revise' }] });
		expect(result.visits.filter((visit) => visit.nodeId === 'plan')).toHaveLength(3);
		expect(visitOf(result.visits, 'review').branch).toBe('exhausted');
		expect(result.end).toMatchObject({ kind: 'handed-over', nodeId: 'person' });
		expect(sent(visitOf(result.visits, 'person'), 'message')).toBe('turned down 3 times');
	});
});

describe('[TC-PDFLOW-393] a trace has a cap on visits and says so when it is reached', () => {
	it('stops a repeat that would go on and names the node it stopped before', () => {
		const result = traceWorkflow({ definition: parsed(reviewFlow(10)), given: [{ nodeId: 'check', branch: 'revise' }], maxVisits: 12 });
		expect(result.visits).toHaveLength(12);
		expect(result.end.kind).toBe('visit-cap');
		expect(result.end.code).toBe('TRACE_VISIT_CAP');
		expect(result.end.message).toContain('12 visits');
	});

	it('does not let the caller raise the cap, and stops on the clock too', () => {
		expect(traceWorkflow({ definition: parsed(reviewFlow(10)), given: [{ nodeId: 'check', branch: 'revise' }], maxVisits: 100_000 }).limits.visits).toBe(TRACE_LIMITS.visits);
		let now = 0;
		const result = traceWorkflow({ definition: parsed(reviewFlow(10)), given: [{ nodeId: 'check', branch: 'revise' }], timeMs: 5, clock: () => (now += 3) });
		expect(result.end.kind).toBe('time-cap');
	});
});

describe('[TC-PDFLOW-394] an output given by hand wins over the past run, and a computed node is not given one', () => {
	it('uses the hand-given branch and output for a node the past run also has', () => {
		const result = traceWorkflow({
			definition: parsed(release(2)),
			past: lastNight,
			given: [{ nodeId: 'tests', branch: 'failure', output: { exitCode: 1, stdout: 'broken' } }, { nodeId: 'ask', branch: 'stop' }],
		});
		const tests = visitOf(result.visits, 'tests');
		expect(tests).toMatchObject({ source: 'given', status: 'failed' });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'build', 'tests', 'ask']);
		expect(result.end.kind).toBe('succeeded');
	});

	it('derives the branch from an output given without one', () => {
		const result = traceWorkflow({ definition: parsed(release(2)), past: lastNight, given: [{ nodeId: 'tests', output: { exitCode: 3, stdout: 'x' } }] });
		expect(visitOf(result.visits, 'tests').status).toBe('failed');
		expect(result.visits.some((visit) => visit.nodeId === 'ask')).toBe(true);
	});

	it('works a condition out from the context and says an output given for it was not used', () => {
		const raw: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'Branch',
			inputs: [{ key: 'size', label: 'Size', type: 'number', default: 5 }],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'big', type: 'condition', config: { left: '{{ inputs.size }}', op: 'gt', right: '10' }, position: at },
				{ id: 'yes', type: 'notify', config: { title: 'big' }, position: at },
				{ id: 'no', type: 'notify', config: { title: 'small' }, position: at },
			],
			edges: [edge('start', 'big'), edge('big', 'yes', 'true'), edge('big', 'no', 'false')],
		};
		const small = traceWorkflow({ definition: parsed(raw), given: [{ nodeId: 'big', branch: 'true' }] });
		expect(visitOf(small.visits, 'big')).toMatchObject({ source: 'computed', branch: 'false', output: { result: false } });
		expect(small.visits.map((visit) => visit.nodeId)).toEqual(['start', 'big', 'no']);
		expect(small.notes).toEqual([expect.objectContaining({ kind: 'computed', nodeId: 'big' })]);
		const big = traceWorkflow({ definition: parsed(raw), inputs: { size: 50 } });
		expect(big.visits.map((visit) => visit.nodeId)).toEqual(['start', 'big', 'yes']);
		// A past run's output for it is not read either: the point is what this definition does with these inputs.
		const past = traceWorkflow({ definition: parsed(raw), past: [step('big', 'succeeded', { result: true }, 'true')] });
		expect(visitOf(past.visits, 'big').branch).toBe('false');
	});
});

describe('[TC-PDFLOW-395] the clean-up is traced when the main path fails as a run would start it', () => {
	const raw = (when?: string): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Cleanup',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: when ? { when } : {}, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'failed at {{ end.nodeId }}', message: '{{ end.code }}: {{ nodes.build.output.stderr }}' }, position: at },
		],
		edges: [edge('start', 'build'), edge('clean', 'tell')],
	});
	const failedBuild: TracePastStep[] = [{ ...step('build', 'failed', { exitCode: 2, stderr: 'no rule' }), code: 'EXIT_NONZERO', message: 'The command exited with 2' }];

	it('runs the clean-up steps with how the run ended', () => {
		const result = traceWorkflow({ definition: parsed(raw()), past: failedBuild });
		expect(result.cleanup).toBe('ran');
		expect(result.end).toMatchObject({ kind: 'failed', nodeId: 'build' });
		const tell = visitOf(result.visits, 'tell');
		expect(tell.cleanup).toBe(true);
		expect(sent(tell, 'title')).toBe('failed at build');
		expect(sent(tell, 'message')).toBe('EXIT_NONZERO: no rule');
	});

	it('does not run it for a run that succeeds, or for a clean-up that is only for cancelled runs', () => {
		expect(traceWorkflow({ definition: parsed(raw()) }).cleanup).toBe('none');
		expect(traceWorkflow({ definition: parsed(raw('cancelled')), past: failedBuild }).cleanup).toBe('none');
	});
});

describe('[TC-PDFLOW-396] a trace never resolves a secret and shows where a real step would insert one', () => {
	it('fills the request path as a step encodes it and names the headers it does not read', () => {
		const raw: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'Http',
			inputs: [{ key: 'name', label: 'Name', type: 'string', default: 'a b/c?d' }],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'call', type: 'http.request', config: { connection: 'deploy-api', method: 'POST', path: '/things/{{ inputs.name }}', body: { name: '{{ inputs.name }}' } }, position: at },
				{ id: 'tell', type: 'notify', config: { title: 'x' }, position: at },
			],
			edges: [edge('start', 'call'), edge('call', 'tell')],
		};
		const call = visitOf(traceWorkflow({ definition: parsed(raw) }).visits, 'call');
		expect(sent(call, 'path')).toBe('/things/a%20b%2Fc%3Fd');
		expect(sent(call, 'body')).toBe('{"name":"a b/c?d"}');
		expect(call.inputs.find((input) => input.field === 'headers')).toMatchObject({ kind: 'placeholder' });
		expect(call.inputs.find((input) => input.field === 'headers')?.value).toContain('deploy-api');
		const tell = visitOf(traceWorkflow({ definition: parsed(raw) }).visits, 'tell');
		expect(tell.inputs.find((input) => input.field === 'targets')?.kind).toBe('placeholder');
	});
});

describe('[TC-PDFLOW-397] the trace fills a node in with the function the engine fills it in with', () => {
	it('gives a step\'s own result (the first problem) and the trace\'s (all of them) from one function', () => {
		const node = { type: 'host.exec', config: { command: 'x', args: ['{{ inputs.a }}', '{{ inputs.b }}', '{{ inputs.c }}'], cwd: '/{{ inputs.a }}' } };
		const context = { inputs: { a: '1', c: '3' }, trigger: {}, nodes: {} };
		const step = renderNodeFields(node, context, { first: true });
		expect(step.problems.map((problem) => problem.expression)).toEqual(['{{ inputs.b }}']);
		const trace = renderNodeFields(node, context);
		expect(trace.problems.map((problem) => problem.expression)).toEqual(['{{ inputs.b }}']);
		expect(trace.fields.map((field) => field.value)).toEqual(['1', '{{ inputs.b }}', '3', '/1']);
		const ok = renderNodeFields(node, { ...context, inputs: { a: '1', b: '2', c: '3' } }, { first: true });
		expect(ok.fields.map((field) => field.value)).toEqual(['1', '2', '3', '/1']);
		expect(evaluateCondition({ type: 'condition', config: { left: '{{ inputs.q }}', op: 'exists' } }, context)).toMatchObject({ ok: true, result: false });
	});
});

describe('[TC-PDFLOW-398] a text longer than a prompt carries fails the visit, and a default branch is followed as an edge', () => {
	it('fails a prompt of more than 4084 bytes once filled in, counting bytes', () => {
		const raw: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'Long',
			inputs: [{ key: 'text', label: 'Text', type: 'text', default: '😀'.repeat(1100) }],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
				{ id: 'say', type: 'agent.prompt', config: { text: '{{ inputs.text }}' }, position: at },
			],
			edges: [edge('start', 'pick'), edge('pick', 'say')],
		};
		const say = visitOf(traceWorkflow({ definition: parsed(raw) }).visits, 'say');
		expect(say.status).toBe('failed');
		expect(say.code).toBe('TEXT_TOO_LONG');
		expect(say.unfilled).toEqual([]);
	});

	it('[TC-PDAUTO-492] fails a command whose argument or folder is too long once filled in, and says which, never its text', () => {
		const long = (extra: Record<string, unknown>, text: string): TraceVisit => visitOf(traceWorkflow({ definition: parsed({
			schema: WORKFLOW_SCHEMA,
			name: 'Long',
			inputs: [{ key: 'text', label: 'Text', type: 'text', default: text }],
			nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, { id: 'work', type: 'host.exec', config: { hostId: BUILD, command: 'work', ...extra }, position: at }],
			edges: [edge('start', 'work')],
		}) }).visits, 'work');
		const argument = long({ args: ['--body', '{{ inputs.text }}{{ inputs.text }}'] }, '界'.repeat(2049));
		expect(argument).toMatchObject({ status: 'failed', code: 'SETTING_TOO_LONG', message: 'Argument 2 (args.1) has 4098 characters once filled in, and a host takes at most 4096', unfilled: [] });
		expect(long({ cwd: '/{{ inputs.text }}' }, '😀'.repeat(1024))).toMatchObject({ status: 'failed', code: 'SETTING_TOO_LONG', message: 'The working folder (cwd) has 1025 characters once filled in, and a host takes at most 1024' });
		// What fits by the agent's count goes on, though JavaScript's `length` says twice as many.
		expect(long({ args: ['{{ inputs.text }}{{ inputs.text }}'], cwd: '/{{ inputs.text }}' }, '😀'.repeat(1023))).toMatchObject({ status: 'succeeded', code: null });
		expect(long({ args: ['{{ inputs.text }}{{ inputs.text }}'] }, '😀'.repeat(2048))).toMatchObject({ status: 'succeeded', code: null });
	});

	it('takes a default branch where the step draws no edge', () => {
		const raw: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'Defaults',
			inputs: [],
			defaults: { any: { failure: 'blocked' } },
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
				{ id: 'blocked', type: 'notify', config: { title: 'blocked' }, position: at },
			],
			edges: [edge('start', 'build')],
		};
		const result = traceWorkflow({ definition: parsed(raw), given: [{ nodeId: 'build', branch: 'failure' }] });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'build', 'blocked']);
	});
});

describe('[TC-PDFLOW-399] a long text is cut on whole characters and says so', () => {
	it('cuts a rendered text at the bound without halving an emoji', () => {
		const raw: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'Cut',
			inputs: [{ key: 'text', label: 'Text', type: 'text', default: `${'a'.repeat(TRACE_LIMITS.fieldChars - 1)}😀tail` }],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'tell', type: 'notify', config: { title: 'x', message: '{{ inputs.text }}' }, position: at },
			],
			edges: [edge('start', 'tell')],
		};
		const message = visitOf(traceWorkflow({ definition: parsed(raw) }).visits, 'tell').inputs.find((input) => input.field === 'message');
		expect(message?.truncated).toBe(true);
		expect(Array.from(message?.value ?? '')).toHaveLength(TRACE_LIMITS.fieldChars);
		expect(message?.value.endsWith('😀')).toBe(true);
		expect(message?.value.endsWith('�')).toBe(false);
	});
});

describe('[TC-PDFLOW-400] what the caller gave for a node that is not in the definition, or not reached, is said', () => {
	it('notes an unknown node and an output the trace never came to', () => {
		const request: TraceRequest = { definition: parsed(release(1)), given: [{ nodeId: 'ghost', branch: 'x' }, { nodeId: 'tell', branch: 'success' }, { nodeId: 'build', branch: 'failure' }] };
		const result = traceWorkflow(request);
		expect(result.notes.map((note) => [note.kind, note.nodeId])).toEqual(expect.arrayContaining([['unknown-node', 'ghost'], ['not-reached', 'tell']]));
	});
});

describe('[TC-PDFLOW-406] a trace never runs a pattern an author wrote', () => {
	const raw = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Pattern',
		inputs: [{ key: 'text', label: 'Text', type: 'string', default: `${'a'.repeat(45)}!` }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'look', type: 'condition', config: { left: '{{ inputs.text }}', op: 'matches', right: '(a+)+$' }, position: at },
			{ id: 'yes', type: 'notify', config: { title: 'matched' }, position: at },
			{ id: 'no', type: 'notify', config: { title: 'not matched' }, position: at },
		],
		edges: [edge('start', 'look'), edge('look', 'yes', 'true'), edge('look', 'no', 'false')],
	});

	it('returns at once on a pattern that would take seconds, and says it cannot tell', () => {
		const began = Date.now();
		const result = traceWorkflow({ definition: parsed(raw()) });
		expect(Date.now() - began).toBeLessThan(500);
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'look', code: 'PATTERN_NOT_RUN' });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'look']);
		expect(visitOf(result.visits, 'look')).toMatchObject({ branch: null, edges: [] });
	});

	it('runs no pattern, without a branch given and with one', () => {
		// Compiling a pattern to check it is allowed (a save does it); matching it is not. Count what matches the author's pattern.
		const real = RegExp.prototype.exec;
		let ran = 0;
		RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
			if (this.source === '(a+)+$') ran += 1;
			return real.call(this, text);
		};
		let without: ReturnType<typeof traceWorkflow>;
		let withBranch: ReturnType<typeof traceWorkflow>;
		try {
			without = traceWorkflow({ definition: parsed(raw()) });
			withBranch = traceWorkflow({ definition: parsed(raw()), given: [{ nodeId: 'look', branch: 'false' }] });
		} finally {
			RegExp.prototype.exec = real;
		}
		expect(ran).toBe(0);
		expect(without.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'look' });
		expect(withBranch.visits.map((visit) => visit.nodeId)).toEqual(['start', 'look', 'no']);
	});

	it('takes the branch a person gave, or the past run had, for it', () => {
		expect(traceWorkflow({ definition: parsed(raw()), given: [{ nodeId: 'look', branch: 'true' }] }).visits.map((visit) => visit.nodeId)).toEqual(['start', 'look', 'yes']);
		const past = traceWorkflow({ definition: parsed(raw()), past: [step('look', 'succeeded', { result: true }, 'true')] });
		expect(visitOf(past.visits, 'look')).toMatchObject({ source: 'past-run', branch: 'true' });
	});
});

describe('[TC-PDFLOW-407] a condition without a supplier never runs a pattern', () => {
	it('answers NO_PATTERN_ENGINE and runs no pattern', () => {
		// Compiling a pattern to check it is allowed (a save does it); matching it is not. Count what matches the author's pattern.
		const real = RegExp.prototype.exec;
		let ran = 0;
		RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
			if (this.source === '(a+)+$') ran += 1;
			return real.call(this, text);
		};
		let result: ReturnType<typeof evaluateCondition>;
		let direct: ReturnType<typeof compareCondition>;
		try {
			const node = { type: 'condition', config: { left: 'aaaa', op: 'matches', right: '(a+)+$' } };
			result = evaluateCondition(node, { inputs: {}, trigger: {}, nodes: {} });
			direct = compareCondition('aaaa', 'matches', '(a+)+$');
		} finally {
			RegExp.prototype.exec = real;
		}
		expect(ran).toBe(0);
		expect(result).toMatchObject({ ok: false, code: 'NO_PATTERN_ENGINE' });
		expect(direct).toMatchObject({ ok: false, code: 'NO_PATTERN_ENGINE' });
	});

	it('answers what a supplier answers, so the engine decides how a pattern runs', () => {
		const node = { type: 'condition', config: { left: 'abc', op: 'matches', right: 'b' } };
		const ask = (pattern: string, _flags: string, subject: string): boolean => subject.includes(pattern);
		expect(evaluateCondition(node, { inputs: {}, trigger: {}, nodes: {} }, { ask })).toMatchObject({ ok: true, result: true, branch: 'true' });
	});
});

describe('[TC-PDFLOW-408] a trace shows the folder an issue.get saves to', () => {
	it('fills in save.folder as a field of the node', () => {
		const node = { type: 'issue.get', config: { issue: '{{ inputs.key }}', save: { folder: 'pdmux-issues/{{ inputs.key }}' } } };
		const rendered = renderNodeFields(node, { inputs: { key: 'AB-1' }, trigger: {}, nodes: {} });
		expect(rendered.fields).toEqual([{ field: 'issue', value: 'AB-1' }, { field: 'save.folder', value: 'pdmux-issues/AB-1' }]);
		const missing = renderNodeFields({ ...node, config: { ...node.config, save: { folder: '{{ nodes.n1.output.dir }}' } } }, { inputs: { key: 'AB-1' }, trigger: {}, nodes: {} });
		expect(missing.problems).toEqual([expect.objectContaining({ field: 'save.folder', code: 'TEMPLATE_MISSING' })]);
	});
});

describe('[TC-PDFLOW-410] a trace reads the issue the run is about', () => {
	const queue = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Queue',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'owner/repo', order: 'oldest' }, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell', program: 'claude' }, position: at },
			{ id: 'read', type: 'issue.get', config: { connection: 'github', issue: '{{ subject.key }}', session: 'pick', save: { folder: 'pdmux-issues/{{ subject.key }}' } }, position: at },
		],
		edges: [edge('start', 'find'), edge('find', 'pick', 'found'), edge('pick', 'read')],
	});

	it('takes the subject from an issue that a search was given as found, and from a past run', () => {
		const read = (result: ReturnType<typeof traceWorkflow>) => result.visits.find((visit) => visit.nodeId === 'read');
		const without = traceWorkflow({ definition: parsed(queue()) });
		// A search found or not: the trace was not given which, so it stops there and `read` is not reached.
		expect(without.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'find' });
		expect(read(without)).toBeUndefined();
		const found = traceWorkflow({ definition: parsed(queue()), given: [{ nodeId: 'find', branch: 'found', output: { found: true, key: 'AB-7', url: 'https://x.test/AB-7' } }] });
		expect(read(found)?.inputs).toEqual(expect.arrayContaining([{ field: 'issue', value: 'AB-7', kind: 'rendered' }, { field: 'save.folder', value: 'pdmux-issues/AB-7', kind: 'rendered' }]));
		const fromRun = traceWorkflow({ definition: parsed(queue()), subject: { key: 'AB-9', url: null }, given: [{ nodeId: 'find', branch: 'found' }] });
		expect(read(fromRun)?.inputs).toEqual(expect.arrayContaining([{ field: 'issue', value: 'AB-9', kind: 'rendered' }]));
	});

	it('keeps the first subject: a second search does not replace it', () => {
		const result = traceWorkflow({ definition: parsed(queue()), subject: { key: 'AB-1', url: null }, given: [{ nodeId: 'find', branch: 'found', output: { found: true, key: 'ZZ-2' } }] });
		expect(result.visits.find((visit) => visit.nodeId === 'read')?.inputs).toEqual(expect.arrayContaining([{ field: 'issue', value: 'AB-1', kind: 'rendered' }]));
	});
});

describe('[TC-PDFLOW-487] the clean-up reads how the run ended as a run records it', () => {
	const raw = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Ending',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
			{ id: 'why', type: 'condition', config: { left: '{{ end.code }}', op: 'eq', right: 'EXIT_NONZERO' }, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'x', message: '{{ end.code }} | {{ end.message }}' }, position: at },
			{ id: 'other', type: 'notify', config: { title: 'other' }, position: at },
		],
		edges: [edge('start', 'build'), edge('clean', 'why'), edge('why', 'tell', 'true'), edge('why', 'other', 'false')],
	});

	it('gives the code and the message the failed step recorded, so a condition on them goes the way the run went', () => {
		const result = traceWorkflow({
			definition: parsed(raw()),
			past: [{ ...step('build', 'failed', { exitCode: 2 }), code: 'EXIT_NONZERO', message: 'The command exited with 2' }],
		});
		expect(visitOf(result.visits, 'why')).toMatchObject({ branch: 'true' });
		expect(sent(visitOf(result.visits, 'tell'), 'message')).toBe('EXIT_NONZERO | build: The command exited with 2');
	});

	it('says it cannot tell, and makes no code up, where the failure recorded none', () => {
		const result = traceWorkflow({ definition: parsed(raw()), given: [{ nodeId: 'build', branch: 'failure' }] });
		expect(result.cleanup).toBe('ran');
		// The condition reads a code nobody recorded: not given, so which way it goes is not known (it is not a failure).
		expect(visitOf(result.visits, 'why')).toMatchObject({ status: 'succeeded', source: 'assumed', branch: null, code: null });
		expect(result.unfilled.map((item) => item.expression)).toContain('{{ end.code }}');
		expect(JSON.stringify(result)).not.toContain('STEP_FAILED');
	});

	it('takes the clean-up steps a run recorded for the steps of the clean-up', () => {
		const result = traceWorkflow({
			definition: parsed(raw()),
			past: [
				{ ...step('build', 'failed', {}), code: 'EXIT_NONZERO', message: 'The command exited with 2' },
				{ ...step('tell', 'succeeded', { sent: true }), cleanup: true },
			],
		});
		expect(visitOf(result.visits, 'tell')).toMatchObject({ source: 'past-run', cleanup: true });
	});
});

describe('[TC-PDFLOW-488] a pattern nobody answered ends the walk as "cannot tell"', () => {
	it('stops on that path, names the node, and picks no branch', () => {
		const result = traceWorkflow({
			definition: parsed({
				schema: WORKFLOW_SCHEMA,
				name: 'Pick',
				nodes: [
					{ id: 'start', type: 'trigger.manual', config: {}, position: at },
					{ id: 'look', type: 'condition', config: { left: 'abc', op: 'matches', right: 'b' }, position: at },
					{ id: 'yes', type: 'notify', config: { title: 'y' }, position: at },
					{ id: 'no', type: 'notify', config: { title: 'n' }, position: at },
				],
				edges: [edge('start', 'look'), edge('look', 'yes', 'true'), edge('look', 'no', 'false')],
			}),
		});
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'look', code: 'PATTERN_NOT_RUN' });
		expect(result.visits.map((visit) => visit.nodeId)).toEqual(['start', 'look']);
		expect(result.followed.nodes).not.toContain('no');
	});
});

/** One node that fills in `message` four thousand characters wide, as often as a chain of `count` allows. */
function wide(count: number, message: string, input: string): { definition: WorkflowDefinition; inputs: Record<string, unknown> } {
	const nodes: Record<string, unknown>[] = [{ id: 'start', type: 'trigger.manual', config: {}, position: at }];
	const edges: Record<string, unknown>[] = [];
	for (let index = 0; index < count; index += 1) {
		nodes.push({ id: `n${index}`, type: 'notify', config: { title: 't', message }, position: at });
		edges.push(edge(index === 0 ? 'start' : `n${index - 1}`, `n${index}`));
	}
	return { definition: parsed({ schema: WORKFLOW_SCHEMA, name: 'Wide', inputs: [{ key: 'a', label: 'A', type: 'text' }], nodes, edges }), inputs: { a: input } };
}

describe('[TC-PDFLOW-489] a trace spends a bounded amount filling in text', () => {
	const refs = (count: number): string => '{{ inputs.a }}'.repeat(count);

	for (const [label, bytes] of [['71 KiB', 71 * 1024], ['230 KiB', 230 * 1024]] as const) {
		it(`stops as "too large" and holds the steps before it, for an input of ${label} named everywhere`, () => {
			const { definition, inputs } = wide(40, refs(280), '\u{1F600}'.repeat(bytes / 4));
			const began = Date.now();
			const result = traceWorkflow({ definition, inputs });
			expect(Date.now() - began).toBeLessThan(250);
			expect(result.end).toMatchObject({ kind: 'too-large', code: 'TRACE_TOO_LARGE' });
			expect(result.visits.length).toBeGreaterThanOrEqual(1);
			expect(JSON.stringify(result).length).toBeLessThan(TRACE_LIMITS.answerBytes);
			for (const visit of result.visits) for (const input of visit.inputs) expect(Array.from(input.value).length).toBeLessThanOrEqual(TRACE_LIMITS.fieldChars);
		});
	}

	it('lists a bounded number of unfilled templates for a text that names thousands', () => {
		const { definition } = wide(1, Array.from({ length: 120 }, (_, index) => `{{ trigger.body.f${index} }}`).join(''), 'x');
		const result = traceWorkflow({ definition });
		expect(result.unfilled.length).toBeLessThanOrEqual(TRACE_LIMITS.problems);
	});

	it('does not spend anything on a trace that fits', () => {
		const { definition, inputs } = wide(5, refs(3), 'short');
		const result = traceWorkflow({ definition, inputs });
		expect(result.end.kind).toBe('succeeded');
		expect(result.visits).toHaveLength(6);
	});
});

describe('[TC-PDFLOW-490] the clock is read inside one visit', () => {
	it('ends as the time cap in the middle of a text, not after it', () => {
		let calls = 0;
		const { definition, inputs } = wide(1, '{{ inputs.a }} '.repeat(250), 'x');
		const result = traceWorkflow({ definition, inputs, clock: () => (calls++ < 3 ? 0 : 10_000) });
		expect(result.end).toMatchObject({ kind: 'time-cap', code: 'TRACE_TIME_CAP' });
	});
});

describe('[TC-PDFLOW-491] the answer is capped, outputs included', () => {
	it('does not add a visit that would take the answer past its cap, whatever the past run held', () => {
		const nodes: Record<string, unknown>[] = [{ id: 'start', type: 'trigger.manual', config: {}, position: at }];
		const edges: Record<string, unknown>[] = [];
		const past: TracePastStep[] = [];
		for (let index = 0; index < 60; index += 1) {
			nodes.push({ id: `x${index}`, type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at });
			edges.push(edge(index === 0 ? 'start' : `x${index - 1}`, `x${index}`));
			past.push(step(`x${index}`, 'succeeded', { stdout: 'y'.repeat(60_000) }));
		}
		const result = traceWorkflow({ definition: parsed({ schema: WORKFLOW_SCHEMA, name: 'Big', nodes, edges }), past });
		expect(result.end).toMatchObject({ kind: 'too-large' });
		expect(JSON.stringify(result).length).toBeLessThan(TRACE_LIMITS.answerBytes + 200_000);
		expect(result.visits.length).toBeGreaterThan(5);
	});
});

describe('[TC-PDFLOW-492] a setting a stored definition holds as a number or a list is still taken as text', () => {
	it('fills args, text, left and a hand-over message as String(x), as a step always did', () => {
		const sendOf = (node: { type: string; config: Record<string, unknown> }, field: string): string | undefined => fieldOf(renderNodeFields(node, { inputs: {}, trigger: {}, nodes: {} }, { first: true }), field);
		const exec = renderNodeFields({ type: 'host.exec', config: { hostId: BUILD, command: 'echo', args: [5, 'a', true, { k: 1 }] } }, { inputs: {}, trigger: {}, nodes: {} }, { first: true });
		expect(exec.fields.filter((item) => item.field.startsWith('args.')).map((item) => item.value)).toEqual(['5', 'a', 'true', '[object Object]']);
		expect(sendOf({ type: 'agent.prompt', config: { text: 42 } }, 'text')).toBe('42');
		expect(sendOf({ type: 'condition', config: { left: 7, op: 'eq', right: '7' } }, 'left')).toBe('7');
		expect(sendOf({ type: 'handoff', config: { message: 3 } }, 'message')).toBe('3');
		expect(sendOf({ type: 'notify', config: { title: 't', message: 3 } }, 'message')).toBeUndefined();
		expect(evaluateCondition({ type: 'condition', config: { left: 7, op: 'eq', right: '7' } }, { inputs: {}, trigger: {}, nodes: {} })).toMatchObject({ ok: true, result: true });
	});
});

describe('[TC-PDFLOW-535] what a caller gives is judged by one walk with no recursion, before anything touches it', () => {
	const nest = (depth: number): unknown => {
		let value: unknown = [];
		for (let index = 0; index < depth; index++) value = [value];
		return value;
	};

	it('refuses a value nested past the depth bound at once, however deep, and does not overflow the stack', () => {
		for (const depth of [33, 1000, 20_000, 60_000]) {
			const value = { inputs: { target: nest(depth) } };
			const took = [0, 1, 2].map(() => {
				const began = performance.now();
				expect(inspectCaller(value), `depth ${depth}`).toEqual({ ok: false, reason: 'depth' });
				return performance.now() - began;
			});
			expect(Math.min(...took), `depth ${depth}`).toBeLessThan(50);
		}
		expect(inspectCaller({ a: nest(CALLER_LIMITS.depth - 2) }).ok).toBe(true);
	});

	it('refuses past the bounds on bytes and on values, and counts a control character as the six bytes it is written as', () => {
		expect(inspectCaller({ a: 'x'.repeat(CALLER_LIMITS.bytes) })).toEqual({ ok: false, reason: 'bytes' });
		expect(inspectCaller({ a: '\u0001'.repeat(Math.ceil(CALLER_LIMITS.bytes / 6)) })).toEqual({ ok: false, reason: 'bytes' });
		expect(inspectCaller(Array.from({ length: CALLER_LIMITS.values + 1 }, () => 1))).toEqual({ ok: false, reason: 'values' });
		expect(inspectCaller({ a: 'fine', b: [1, 2, { c: null }] }).ok).toBe(true);
		expect(jsonBytes('\u0001')).toBe(6);
		expect(jsonBytes('\u{1F600}')).toBe(4);
		expect(jsonBytes('"\\')).toBe(4);
		expect(jsonBytes('\n')).toBe(2);
	});
});

describe('[TC-PDFLOW-537] the budgets count the bytes of the JSON encoding', () => {
	const flood = (character: string, count: number): { definition: WorkflowDefinition; inputs: Record<string, unknown> } => {
		const nodes: Record<string, unknown>[] = [{ id: 'start', type: 'trigger.manual', config: {}, position: at }];
		const edges: Record<string, unknown>[] = [];
		for (let index = 0; index < 20; index += 1) {
			nodes.push({ id: `n${index}`, type: 'notify', config: { title: 't', message: '{{ inputs.a }}'.repeat(40) }, position: at });
			edges.push(edge(index === 0 ? 'start' : `n${index - 1}`, `n${index}`));
		}
		return { definition: parsed({ schema: WORKFLOW_SCHEMA, name: 'Flood', inputs: [{ key: 'a', label: 'A', type: 'text' }], nodes, edges }), inputs: { a: character.repeat(count) } };
	};

	for (const [label, character, count] of [['control characters', '\u0001', 9_000], ['characters outside the basic plane', '\u{1F600}', 14_000], ['quotes', '"', 27_000]] as const) {
		it(`holds the serialized answer under its cap for ${label}`, () => {
			const { definition, inputs } = flood(character, count);
			const result = traceWorkflow({ definition, inputs });
			const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
			expect(result.end.kind, label).toBe('too-large');
			expect(bytes, label).toBeLessThan(TRACE_LIMITS.answerBytes + 120_000);
		});
	}
});

describe('[TC-PDFLOW-538] a trace never chooses between named branches: the path stops and the step is named', () => {
	const flow = (node: Record<string, unknown>, edges: Array<[string, string]>): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Kinds',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'p', type: 'agent.prompt', config: { text: 'hi' }, position: at },
			{ ...node, position: at },
			{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
			{ id: 'b', type: 'notify', config: { title: 'b' }, position: at },
		],
		edges: [edge('start', 'pick'), edge('pick', 'p'), edge('p', String(node.id)), ...edges.map(([when, to]) => edge(String(node.id), to, when))],
	});
	it('[TC-PDWEB-567] lists a judge’s written answers only once, by id', () => {
		const judge = { id: 'x', type: 'agent.judge', config: { hostId: BUILD, prompt: 'OK?', choices: [{ id: 'bad', description: 'Bad' }, { id: 'good', description: 'Good' }] } };
		const definition = parsed(flow(judge, [['bad', 'a'], ['good', 'b']]));
		const result = traceWorkflow({ definition });
		const visit = result.visits.find((v) => v.nodeId === 'x');
		expect(visit?.inputs.filter((input) => input.field === 'choices')).toEqual([{ field: 'choices', value: 'bad, good', kind: 'fixed' }]);
	});

	const kinds: Array<[string, Record<string, unknown>, Array<[string, string]>]> = [
		['approval', { id: 'x', type: 'approval', config: { title: 'Go?', options: [{ id: 'stop', label: 'Stop' }, { id: 'go', label: 'Go' }] } }, [['stop', 'a'], ['go', 'b']]],
		['judge', { id: 'x', type: 'agent.judge', config: { hostId: BUILD, prompt: 'ok?', choices: [{ id: 'bad', description: 'Bad' }, { id: 'good', description: 'Good' }] } }, [['bad', 'a'], ['good', 'b']]],
		['issue search', { id: 'x', type: 'issue.find', config: { connection: 'github', project: 'owner/repo', order: 'oldest' } }, [['found', 'a'], ['none', 'b']]],
		['check', { id: 'x', type: 'session.check', config: { since: 'p', rules: [{ id: 'r', kind: 'ran', tool: 'Bash', command: '^make' }] } }, [['pass', 'a'], ['fail', 'b']]],
		['wait', { id: 'x', type: 'agent.wait', config: {} }, [['idle', 'a'], ['waiting', 'b']]],
		['command with an outcome', { id: 'x', type: 'host.exec', config: { hostId: BUILD, command: 'make' } }, [['failure', 'a'], ['success', 'b']]],
	];

	for (const [label, node, edges] of kinds) {
		it(`${label}: shown, nothing after it followed, and named as the answer needed`, () => {
			const parsedFlow = parseWorkflow(flow(node, edges));
			if (!parsedFlow.ok) throw new Error(JSON.stringify(parsedFlow.issues));
			const result = traceWorkflow({ definition: parsedFlow.definition });
			const named = edges.some(([when]) => when !== 'success' && when !== 'failure');
			if (named) {
				expect(result.end, label).toMatchObject({ kind: 'cannot-tell', nodeId: 'x', code: 'ANSWER_NEEDED' });
				expect(result.visits.map((visit) => visit.nodeId), label).toEqual(['start', 'pick', 'p', 'x']);
				expect(result.followed.edges.filter((id) => id.startsWith('x-')), label).toEqual([]);
			} else {
				expect(result.end.kind, label).toBe('succeeded');
			}
		});
	}

	it('a repeat group stops as a whole when a step inside needs an answer, and does not start the next pass', () => {
		const result = traceWorkflow({ definition: parsed(reviewFlow(3)) });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'check' });
		expect(result.visits.filter((visit) => visit.nodeId === 'plan')).toHaveLength(1);
		expect(result.visits.map((visit) => visit.nodeId)).not.toContain('build');
	});

	it('goes on down the other path while one waits for an answer, and ends as "cannot tell" when any path stopped', () => {
		const result = traceWorkflow({
			definition: parsed({
				schema: WORKFLOW_SCHEMA,
				name: 'Two paths',
				nodes: [
					{ id: 'start', type: 'trigger.manual', config: {}, position: at },
					{ id: 'ask', type: 'approval', config: { title: 'Go?', options: [{ id: 'go', label: 'Go' }, { id: 'stop', label: 'Stop' }] }, position: at },
					{ id: 'after', type: 'notify', config: { title: 'after' }, position: at },
					{ id: 'other', type: 'notify', config: { title: 'other' }, position: at },
				],
				edges: [edge('start', 'ask'), edge('ask', 'after', 'go'), edge('start', 'other')],
			}),
		});
		expect(result.visits.map((visit) => visit.nodeId).sort()).toEqual(['ask', 'other', 'start']);
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'ask' });
	});
});

describe('[TC-PDFLOW-539] a value the trace was not given is never a failure and never starts the clean-up', () => {
	it('goes on past an assumed command and an assumed search whose output is read, marks it, and ends without a clean-up', () => {
		const result = traceWorkflow({
			definition: parsed({
				schema: WORKFLOW_SCHEMA,
				name: 'Not given',
				nodes: [
					{ id: 'start', type: 'trigger.manual', config: {}, position: at },
					{ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
					{ id: 'tell', type: 'notify', config: { title: 'x', message: 'built {{ nodes.build.output.stdout }}' }, position: at },
					{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
					{ id: 'sweep', type: 'notify', config: { title: 'cleaned' }, position: at },
				],
				edges: [edge('start', 'build'), edge('build', 'tell'), edge('clean', 'sweep')],
			}),
		});
		expect(visitOf(result.visits, 'tell')).toMatchObject({ status: 'succeeded', code: null });
		expect(visitOf(result.visits, 'tell').unfilled).toEqual([expect.objectContaining({ expression: '{{ nodes.build.output.stdout }}', fails: false })]);
		expect(result.end.kind).toBe('succeeded');
		expect(result.cleanup).toBe('none');
		expect(result.visits.some((visit) => visit.cleanup)).toBe(false);
	});

	it('goes on past a condition that reads what was not given only as "cannot tell", never as a failed step', () => {
		const result = traceWorkflow({
			definition: parsed({
				schema: WORKFLOW_SCHEMA,
				name: 'Read',
				nodes: [
					{ id: 'start', type: 'trigger.manual', config: {}, position: at },
					{ id: 'build', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
					{ id: 'c', type: 'condition', config: { left: '{{ nodes.build.output.exitCode }}', op: 'eq', right: '0' }, position: at },
					{ id: 'ok', type: 'notify', config: { title: 'ok' }, position: at },
					{ id: 'bad', type: 'notify', config: { title: 'bad' }, position: at },
				],
				edges: [edge('start', 'build'), edge('build', 'c'), edge('c', 'ok', 'true'), edge('c', 'bad', 'false')],
			}),
		});
		expect(visitOf(result.visits, 'c')).toMatchObject({ status: 'succeeded', branch: null, edges: [] });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.cleanup).toBe('none');
	});
});

describe('[TC-PDFLOW-540] a failure the trace is certain of leaves the message a run leaves', () => {
	const flow = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Certain',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'w', type: 'delay', config: { ms: 1000 }, position: at },
			{ id: 'n', type: 'host.exec', config: { hostId: BUILD, command: 'deploy', args: ['{{ nodes.w.output.nope }}'] }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'x', message: '{{ end.code }} | {{ end.message }}' }, position: at },
		],
		edges: [edge('start', 'w'), edge('w', 'n'), edge('clean', 'tell')],
	});

	it('fails a step that reads a key a worked-out output has not, with the engine\'s message, and the clean-up reads the same', () => {
		const result = traceWorkflow({ definition: parsed(flow()) });
		const message = stepFailureMessage('n', 'Nothing at nodes.w.output.nope');
		expect(message).toBe('n: Nothing at nodes.w.output.nope');
		expect(visitOf(result.visits, 'n')).toMatchObject({ status: 'failed', code: 'TEMPLATE_MISSING', message: 'Nothing at nodes.w.output.nope' });
		expect(result.end).toMatchObject({ kind: 'failed', nodeId: 'n', code: 'TEMPLATE_MISSING', message });
		expect(result.cleanup).toBe('ran');
		expect(sent(visitOf(result.visits, 'tell'), 'message')).toBe(`TEMPLATE_MISSING | ${message}`);
	});
});

describe('[TC-PDFLOW-541] a trace that assumed anything says it once, as its premise, and never a bare "succeeded"', () => {
	it('keeps every assumed step visible so a screen can say "if every step ends the ordinary way"', () => {
		const result = traceWorkflow({ definition: parsed(release(2)), inputs: { target: 'web' } });
		expect(result.visits.some((visit) => visit.source === 'assumed')).toBe(true);
		expect(result.end.kind).toBe('succeeded');
		expect(result.undecided).toEqual([]);
	});
});

describe('[TC-PDFLOW-543] the English sentence of a pattern note promises no false', () => {
	it('says the pattern was not run and where the answer came from, and never "else false"', () => {
		const parsedFlow = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'P',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'look', type: 'condition', config: { left: 'x', op: 'matches', right: 'x' }, position: at },
				{ id: 'yes', type: 'notify', config: { title: 't' }, position: at },
			],
			edges: [edge('start', 'look'), edge('look', 'yes', 'true')],
		});
		if (!parsedFlow.ok) throw new Error(JSON.stringify(parsedFlow.issues));
		const result = traceWorkflow({ definition: parsedFlow.definition, given: [{ nodeId: 'look', branch: 'true' }] });
		const note = result.notes.find((item) => item.code === 'PATTERN_NOT_RUN');
		expect(note?.message).toContain('did not work out');
		expect(note?.message).not.toContain('else false');
	});
});

const gate = (left: string, op: string, right?: string, trigger = 'trigger.manual'): Raw => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Gate',
	inputs: [{ key: 'x', label: 'X', type: 'string', required: false }],
	nodes: [
		{ id: 'start', type: trigger, config: trigger === 'trigger.schedule' ? { cron: '*/5 * * * *' } : {}, position: at },
		{ id: 'c', type: 'condition', config: { left, op, ...(right === undefined ? {} : { right }) }, position: at },
		{ id: 'yes', type: 'notify', config: { title: 'yes' }, position: at },
		{ id: 'no', type: 'notify', config: { title: 'no' }, position: at },
	],
	edges: [edge('start', 'c'), edge('c', 'yes', 'true'), edge('c', 'no', 'false')],
});

describe('[TC-PDFLOW-558] a reference the trace was not given is "not given" through every operator, exists included', () => {
	for (const op of ['exists', 'eq', 'ne', 'contains'] as const) {
		it(`cannot tell ${op} on a trigger value that was not given, names the step and lists the reference`, () => {
			const result = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', op, 'v')) });
			expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
			expect(result.undecided.map((item) => item.nodeId)).toEqual(['c']);
			expect(result.unfilled.map((item) => item.expression)).toContain('{{ trigger.body.ref }}');
			expect(result.visits.map((visit) => visit.nodeId)).not.toContain('yes');
			expect(result.visits.map((visit) => visit.nodeId)).not.toContain('no');
		});
	}

	it('cannot tell exists on an input that was not given, and takes the branch when it was given as empty', () => {
		expect(traceWorkflow({ definition: parsed(gate('{{ inputs.x }}', 'exists')) }).end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		const given = traceWorkflow({ definition: parsed(gate('{{ inputs.x }}', 'exists')), inputs: { x: '' } });
		expect(given.end.kind).toBe('succeeded');
		expect(visitOf(given.visits, 'c').branch).toBe('false');
	});

	it('takes the branch a run takes when the trigger was given and the key is really absent', () => {
		const result = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', 'exists')), trigger: { body: {} } });
		expect(result.end.kind).toBe('succeeded');
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'false' });
		const present = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', 'exists')), trigger: { body: { ref: 'main' } } });
		expect(visitOf(present.visits, 'c').branch).toBe('true');
	});

	it('cannot tell exists on a key of an assumed step\'s output', () => {
		const flow: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'A',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'run', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
				{ id: 'c', type: 'condition', config: { left: '{{ nodes.run.output.stdout }}', op: 'exists' }, position: at },
				{ id: 'yes', type: 'notify', config: { title: 'y' }, position: at },
			],
			edges: [edge('start', 'run'), edge('run', 'c'), edge('c', 'yes', 'true')],
		};
		const assumed = traceWorkflow({ definition: parsed(flow) });
		expect(assumed.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		const known = traceWorkflow({ definition: parsed(flow), given: [{ nodeId: 'run', output: { exitCode: 0 } }] });
		expect(visitOf(known.visits, 'c')).toMatchObject({ source: 'computed', branch: 'false' });
	});
});

describe('[TC-PDFLOW-559] inside a repeat the loose rule applies only to a step whose output the trace has', () => {
	const loop = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Loop',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'loop', type: 'repeat', config: { max: 3 }, position: at },
			{ id: 'run', type: 'host.exec', group: 'loop', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'c', type: 'condition', group: 'loop', config: { left: '{{ nodes.run.output.stdout }}', op: 'ne', right: 'zzz' }, position: at },
			{ id: 'again', type: 'approval', group: 'loop', config: { title: 'a', options: [{ id: 'more', label: 'M' }, { id: 'enough', label: 'E' }] }, position: at },
			{ id: 'done', type: 'notify', config: { title: 'done' }, position: at },
		],
		edges: [edge('start', 'loop'), edge('run', 'c'), edge('c', 'again', 'true'), edge('c', 'again', 'false'), edge('again', 'loop', 'more'), edge('loop', 'done', 'done')],
	});

	it('does not read a missing key of an assumed step as empty: the condition cannot be told', () => {
		const result = traceWorkflow({ definition: parsed(loop()), given: [{ nodeId: 'again', branch: 'enough' }] });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.unfilled.map((item) => item.expression)).toContain('{{ nodes.run.output.stdout }}');
	});

	it('still reads a missing key of a step whose output was given as empty, as a run does', () => {
		const result = traceWorkflow({ definition: parsed(loop()), given: [{ nodeId: 'run', output: { exitCode: 0 } }, { nodeId: 'again', branch: 'enough' }] });
		expect(visitOf(result.visits, 'c', 1)).toMatchObject({ source: 'computed', branch: 'true' });
	});
});

describe('[TC-PDFLOW-560] the trigger step and the clean-up entry leave what the engine leaves, from the same functions', () => {
	// Literals, not the functions under test: what a run stores on the trigger step is `{ type: <how it was started> }`.
	it('trigger.manual: the output is {"type":"manual"} and `type eq manual` is computed true', () => {
		const result = traceWorkflow({ definition: parsed(gate('{{ nodes.start.output.type }}', 'eq', 'manual')) });
		expect(visitOf(result.visits, 'start').output).toEqual({ type: 'manual' });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
	});

	for (const type of ['trigger.schedule', 'trigger.webhook', 'trigger.event'] as const) {
		it(`${type}: how the run starts is not in the definition (a run may be started by hand), so its type is not given`, () => {
			const raw = gate('{{ nodes.start.output.type }}', 'eq', 'webhook', type);
			if (type === 'trigger.event') (raw.nodes[0] as { config: unknown }).config = { event: 'session.waiting' };
			const result = traceWorkflow({ definition: parsed(raw) });
			expect(visitOf(result.visits, 'start').output).toEqual({});
			expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		});
	}

	it('takes the trigger step from the past run, whatever else it kept (a start approval\'s title), with its kind', () => {
		const stored = { type: 'manual', title: 'Start Gate?', start: true };
		const result = traceWorkflow({ definition: parsed(gate('{{ nodes.start.output.title }}', 'eq', 'Start Gate?', 'trigger.webhook')), past: [step('start', 'succeeded', stored)] });
		expect(visitOf(result.visits, 'start')).toMatchObject({ source: 'past-run', output: stored });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
	});

	it('a start approval\'s keys on a manual trigger of a version that asks are not given, never a certain failure', () => {
		const result = traceWorkflow({ definition: parsed({ ...gate('{{ nodes.start.output.title }}', 'exists'), requireStartApproval: true }) });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.unfilled.map((item) => [item.expression, item.fails])).toEqual([['{{ nodes.start.output.title }}', false]]);
	});

	it('the entry cuts the message at 512 code points, a whole character at a time (an emoji at the cut)', () => {
		const message = `${'a'.repeat(511)}${'\u{1F600}'.repeat(5)}`;
		const cut = String(cleanupEntryOutput({ status: 'failed', message }).message);
		expect(Array.from(cut)).toHaveLength(512);
		expect(cut.endsWith('\u{1F600}')).toBe(true);
		expect(cut.slice(0, 511)).toBe('a'.repeat(511));
		expect(String(cleanupEntryOutput({ status: 'failed', message: 'x'.repeat(600) }).message)).toHaveLength(512);
	});

	it('the clean-up entry records the end as cleanupEntryOutput, and a field the trace does not know is left out', () => {
		expect(cleanupEntryOutput({ status: 'failed', code: 'X', message: 'm', nodeId: 'n' })).toEqual({ status: 'failed', code: 'X', message: 'm', nodeId: 'n' });
		expect(cleanupEntryOutput({ status: 'failed', nodeId: 'n' })).toEqual({ status: 'failed', nodeId: 'n' });
		expect(cleanupEntryOutput({ status: 'failed', code: null, message: null, nodeId: null })).toEqual({ status: 'failed', code: null, message: null, nodeId: null });
		const flow: Raw = {
			schema: WORKFLOW_SCHEMA,
			name: 'C',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'w', type: 'delay', config: { ms: 1000 }, position: at },
			{ id: 'n', type: 'host.exec', config: { hostId: BUILD, command: 'deploy', args: ['{{ nodes.w.output.nope }}'] }, position: at },
				{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
				{ id: 'tell', type: 'notify', config: { title: '{{ end.status }}', message: '{{ nodes.clean.output.status }} {{ nodes.clean.output.nodeId }} {{ nodes.clean.output.code }}' }, position: at },
			],
			edges: [edge('start', 'w'), edge('w', 'n'), edge('clean', 'tell')],
		};
		const result = traceWorkflow({ definition: parsed(flow) });
		const entry = visitOf(result.visits, 'clean');
		expect(entry.output).toEqual(cleanupEntryOutput({ status: 'failed', nodeId: 'n', code: 'TEMPLATE_MISSING', message: stepFailureMessage('n', 'Nothing at nodes.w.output.nope') }));
		expect(sent(visitOf(result.visits, 'tell'), 'message')).toBe('failed n TEMPLATE_MISSING');
	});
});

describe('[TC-PDFLOW-561] the whole answer is bounded, in bytes, and its own unfilled list is bounded with a count', () => {
	const many = (count: number, text: string): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Many',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'cmd', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
			...Array.from({ length: count }, (_, i) => ({ id: `m${i}`, type: 'notify', config: { title: 't', message: text + Array.from({ length: 20 }, (__, k) => `{{ nodes.cmd.output.${'k'.repeat(40)}${k} }}`).join('') }, position: at })),
		],
		edges: [edge('start', 'cmd'), edge('cmd', 'm0'), ...Array.from({ length: count - 1 }, (_, i) => edge(`m${i}`, `m${i + 1}`))],
	});

	it('keeps the serialized answer at or under the budget, and lists at most TRACE_LIMITS.unfilledListed with the rest counted', () => {
		const result = traceWorkflow({ definition: parsed(many(60, 't')) });
		expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(TRACE_LIMITS.answerBytes);
		expect(result.unfilled.length).toBeLessThanOrEqual(TRACE_LIMITS.unfilledListed);
		const carried = result.visits.reduce((sum, visit) => sum + visit.unfilled.length, 0);
		expect(result.unfilled.length + result.unfilledMore).toBe(carried);
		expect(result.unfilledMore).toBeGreaterThan(0);
	});

	// The reviewer's two shapes: each is over 1 MiB when text is counted in characters or an unfilled entry is counted once.
	const chain = (count: number, config: (i: number) => Record<string, unknown>, head: Array<Record<string, unknown>> = []): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'P',
		nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, ...head, ...Array.from({ length: count }, (_, i) => ({ id: `k${i}`, type: 'notify', config: config(i), position: at }))],
		edges: [edge('start', head.length ? 'cmd' : 'k0'), ...(head.length ? [edge('cmd', 'k0')] : []), ...Array.from({ length: count - 1 }, (_, i) => edge(`k${i}`, `k${i + 1}`))],
	});

	it('keeps a 60-step chain of control characters (six bytes of answer for one of the request) under 1 MiB', () => {
		const control = String.fromCharCode(1).repeat(3990);
		const result = traceWorkflow({ definition: parsed(chain(60, () => ({ title: 't', message: control }))) });
		const bytes = Buffer.byteLength(JSON.stringify(result));
		expect(bytes).toBeLessThanOrEqual(TRACE_LIMITS.answerBytes);
		expect(bytes, 'the shape must be big enough to matter').toBeGreaterThan(TRACE_LIMITS.answerBytes * 0.9);
	});

	it('keeps 98 steps that each name a long missing path under 1 MiB, the unfilled entries counted twice', () => {
		const path = (n: number): string => `{{ nodes.cmd.output.${Array.from({ length: 60 }, (_, k) => (k === 0 ? `n${n}_` : `s${k}_`).padEnd(63, 'k')).join('.')} }}`;
		const cmd = { id: 'cmd', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at };
		const result = traceWorkflow({ definition: parsed(chain(98, (i) => ({ title: 't', message: path(i) }), [cmd])) });
		const bytes = Buffer.byteLength(JSON.stringify(result));
		expect(bytes).toBeLessThanOrEqual(TRACE_LIMITS.answerBytes);
		expect(bytes, 'the shape must be big enough to matter').toBeGreaterThan(TRACE_LIMITS.answerBytes * 0.9);
	});
});

describe('[TC-PDFLOW-562] a number is counted at the length it is written', () => {
	it('refuses a list of long numbers that a flat guess would have let in', () => {
		const wide = Array.from({ length: 12_000 }, () => -1.2345678901234567e-7);
		const flat = Array.from({ length: 12_000 }, () => 1);
		expect(inspectCaller(flat, { bytes: 70_000, values: 50_000, depth: 32 }).ok).toBe(true);
		expect(inspectCaller(wide, { bytes: 70_000, values: 50_000, depth: 32 })).toEqual({ ok: false, reason: 'bytes' });
		expect(JSON.stringify(wide).length).toBeGreaterThan(70_000);
	});
});

describe('[TC-PDFLOW-563] a branch given for a condition the trace cannot decide is used, and one it can decide is not', () => {
	it('uses the given branch, marked as given, when the condition names a value not given', () => {
		const result = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', 'exists')), given: [{ nodeId: 'c', branch: 'true' }] });
		expect(result.end.kind).toBe('succeeded');
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'given', branch: 'true' });
		expect(result.visits.map((visit) => visit.nodeId)).toContain('yes');
		expect(result.undecided).toEqual([]);
		// It was used: no note says it was not.
		expect(result.notes.filter((note) => note.code === 'GIVEN_NOT_USED')).toEqual([]);
	});

	it('keeps its own branch when it can tell and the given one differs, and says the given one was not used', () => {
		const result = traceWorkflow({ definition: parsed(gate('a', 'eq', 'a')), given: [{ nodeId: 'c', branch: 'false' }] });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
		const note = result.notes.find((item) => item.code === 'GIVEN_NOT_USED');
		expect(note?.nodeId).toBe('c');
		expect(note?.message).toContain('takes true');
	});
});

describe('[TC-PDFLOW-578] the clean-up entry\'s left-out keys are not given, never absent', () => {
	const flow = (read: string, op = 'exists'): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'C',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'cmd', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: {}, position: at },
			{ id: 'c', type: 'condition', config: { left: read, op }, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'x', message: 'code {{ nodes.clean.output.code }}' }, position: at },
		],
		edges: [edge('start', 'cmd'), edge('clean', 'c'), edge('c', 'tell', 'true')],
	});

	for (const [label, given] of [['the branch failure', { nodeId: 'cmd', branch: 'failure' }], ['exit code 1', { nodeId: 'cmd', branch: 'failure', output: { exitCode: 1 } }]] as const) {
		it(`reads code as not given after a failure given as ${label}: no certain failure, and a condition on it cannot be told`, () => {
			const result = traceWorkflow({ definition: parsed(flow('{{ nodes.clean.output.code }}')), given: [given] });
			expect(result.cleanup).toBe('ran');
			expect(visitOf(result.visits, 'clean').output).toEqual({ status: 'failed', nodeId: 'cmd' });
			expect(result.undecided.map((item) => item.nodeId)).toEqual(['c']);
			expect(result.unfilled.map((item) => [item.expression, item.fails])).toEqual([['{{ nodes.clean.output.code }}', false]]);
		});
	}

	it('still reads status as given', () => {
		const result = traceWorkflow({ definition: parsed(flow('{{ nodes.clean.output.status }}', 'exists')), given: [{ nodeId: 'cmd', branch: 'failure' }] });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
	});
});

describe('[TC-PDFLOW-581] what is known of a step is kept per pass of a repeat', () => {
	const loop = (): Raw => ({
		schema: WORKFLOW_SCHEMA,
		name: 'Loop',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'loop', type: 'repeat', config: { max: 3 }, position: at },
			{ id: 'cmd', type: 'host.exec', group: 'loop', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'c', type: 'condition', group: 'loop', config: { left: '{{ nodes.cmd.output.stdout }}', op: 'eq', right: 'ok' }, position: at },
			{ id: 'again', type: 'approval', group: 'loop', config: { title: 'a', options: [{ id: 'more', label: 'M' }, { id: 'enough', label: 'E' }] }, position: at },
			{ id: 'after', type: 'notify', config: { title: 'after {{ nodes.loop.output.pass }}' }, position: at },
		],
		edges: [edge('start', 'loop'), edge('cmd', 'c'), edge('c', 'again', 'false'), edge('c', 'again', 'true'), edge('again', 'loop', 'more'), edge('loop', 'after', 'done')],
	});

	it('does not read pass 2\'s missing output as empty when only pass 1 was given', () => {
		const result = traceWorkflow({ definition: parsed(loop()), given: [{ nodeId: 'cmd', pass: 1, output: { stdout: 'no' } }, { nodeId: 'again', branch: 'more' }] });
		expect(visitOf(result.visits, 'c', 1)).toMatchObject({ source: 'computed', branch: 'false' });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(visitOf(result.visits, 'c', 2).source).toBe('assumed');
	});

	it('reads the frame\'s own output after the passes, as known', () => {
		const result = traceWorkflow({ definition: parsed(loop()), given: [{ nodeId: 'cmd', output: { stdout: 'no' } }, { nodeId: 'again', pass: 1, branch: 'more' }, { nodeId: 'again', pass: 2, branch: 'more' }, { nodeId: 'again', pass: 3, branch: 'enough' }] });
		expect(visitOf(result.visits, 'loop').output).toEqual({ pass: 3, max: 3 });
		expect(sent(visitOf(result.visits, 'after'), 'title')).toBe('after 3');
	});
});

describe('[TC-PDFLOW-582] a given branch the trace drops says so, and one a step cannot take is refused', () => {
	it('notes a given failure on a condition it cannot tell, and asks', () => {
		const result = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', 'exists')), given: [{ nodeId: 'c', branch: 'failure' }] });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.notes.find((note) => note.code === 'GIVEN_NOT_USED')).toMatchObject({ nodeId: 'c' });
	});

	it('notes an output given with no branch for a condition it cannot tell', () => {
		const result = traceWorkflow({ definition: parsed(gate('{{ trigger.body.ref }}', 'exists')), given: [{ nodeId: 'c', output: { result: true } }] });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.notes.find((note) => note.code === 'GIVEN_NOT_USED')).toMatchObject({ nodeId: 'c' });
	});

	it('refuses a branch a condition cannot take with a sentence naming the node and its branches', () => {
		expect(givenBranchProblem(parsed(gate('a', 'eq', 'a')), [{ nodeId: 'c', branch: 'maybe' }])).toBe('c (condition) has the branches success, failure, true, false: it cannot take maybe');
		expect(givenBranchProblem(parsed(gate('a', 'eq', 'a')), [{ nodeId: 'c', branch: 'true' }, { nodeId: 'c', branch: 'failure' }, { nodeId: 'zz', branch: 'maybe' }])).toBeNull();
	});
});

describe('[TC-PDFLOW-583] subject and end are not given until the trace has them', () => {
	it('cannot tell exists on subject.key with no subject, and reads it with one', () => {
		expect(traceWorkflow({ definition: parsed(gate('{{ subject.key }}', 'exists')) }).end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		const given = traceWorkflow({ definition: parsed(gate('{{ subject.key }}', 'exists')), subject: { key: 'AB-1', url: null } });
		expect(visitOf(given.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
	});
});

describe('[TC-PDFLOW-580] a given branch is refused where the definition would refuse it as an edge\'s when, for every kind', () => {
	const flow: Raw = {
		schema: WORKFLOW_SCHEMA,
		name: 'Kinds',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'run', type: 'host.exec', config: { hostId: BUILD, command: 'make' }, position: at },
			{ id: 'ask', type: 'approval', config: { title: 'a', options: [{ id: 'go', label: 'Go' }, { id: 'stop', label: 'Stop' }] }, position: at },
			{ id: 'loop', type: 'repeat', config: { max: 2 }, position: at },
			{ id: 'inner', type: 'approval', group: 'loop', config: { title: 'i', options: [{ id: 'more', label: 'M' }, { id: 'enough', label: 'E' }] }, position: at },
		],
		edges: [edge('start', 'run'), edge('run', 'ask'), edge('ask', 'loop', 'go'), edge('inner', 'loop', 'more')],
	};
	const problem = (nodeId: string, branch: string): string | null => givenBranchProblem(parsed(flow), [{ nodeId, branch }]);

	it('refuses an answer an approval, a command, a trigger and a repeat\'s inner step do not have, and names what they have', () => {
		expect(problem('ask', 'maybe')).toBe('ask (approval) has the branches success, failure, go, stop: it cannot take maybe');
		expect(problem('run', 'maybe')).toBe('run (host.exec) has the branches success, failure: it cannot take maybe');
		expect(problem('start', 'failure')).toBe('start (trigger.manual) has the branches success: it cannot take failure');
		expect(problem('inner', 'maybe')).toContain('inner (approval)');
		expect(problem('loop', 'maybe')).toContain('loop (repeat)');
	});

	it('lets through every branch the kind has, a repeat\'s own and its inner steps\' included', () => {
		for (const [nodeId, branch] of [['ask', 'go'], ['ask', 'failure'], ['run', 'success'], ['run', 'failure'], ['inner', 'enough'], ['loop', 'done'], ['loop', 'more']] as const) {
			expect(problem(nodeId, branch), `${nodeId} ${branch}`).toBeNull();
		}
	});
});

describe('[TC-PDFLOW-579] the traced version shapes the trigger step\'s keys; the past run only fills their values', () => {
	const flow = (approval: boolean | undefined, read: string): Raw => ({ ...gate(read, 'exists'), ...(approval === undefined ? {} : { requireStartApproval: approval }) });
	const asked = [step('start', 'succeeded', { type: 'manual', trigger: 'manual', start: true, title: 'Start Gate?' })];
	const plain = [step('start', 'succeeded', { type: 'manual' })];

	it('a version that asks, traced from a run of one that did not: the title is not given, never a certain miss', () => {
		const result = traceWorkflow({ definition: parsed(flow(true, '{{ nodes.start.output.title }}')), past: plain });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
		expect(result.unfilled.map((item) => [item.expression, item.fails])).toEqual([['{{ nodes.start.output.title }}', false]]);
	});

	it('a version that does not ask, traced from a run of one that did: the title is absent, a certain false', () => {
		const result = traceWorkflow({ definition: parsed(flow(false, '{{ nodes.start.output.title }}')), past: asked });
		expect(visitOf(result.visits, 'start').output).toEqual({ type: 'manual' });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'false' });
	});

	it('a version that asks keeps the values the run has', () => {
		const result = traceWorkflow({ definition: parsed(flow(true, '{{ nodes.start.output.title }}')), past: asked });
		expect(visitOf(result.visits, 'c')).toMatchObject({ source: 'computed', branch: 'true' });
	});

	it('a manual start with nothing said about approval is absent in the title; a webhook\'s is not given', () => {
		expect(visitOf(traceWorkflow({ definition: parsed(flow(undefined, '{{ nodes.start.output.title }}')) }).visits, 'c')).toMatchObject({ source: 'computed', branch: 'false' });
		const hook = traceWorkflow({ definition: parsed({ ...gate('{{ nodes.start.output.title }}', 'exists', undefined, 'trigger.webhook') }) });
		expect(hook.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'c' });
	});
});

describe('[TC-PDFLOW-637] a way a default or a repeat group gives a step is a choice the trace does not make', () => {
	const nodes = (grouped: boolean): Array<Record<string, unknown>> => [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
		...(grouped ? [{ id: 'loop', type: 'repeat', config: { max: 2 }, position: at }] : []),
		{ id: 'wait', type: 'agent.wait', config: {}, position: at, ...(grouped ? { group: 'loop' } : {}) },
		{ id: 'done', type: 'notify', config: { title: 'idle' }, position: at },
		{ id: 'note', type: 'notify', config: { title: 'interrupted' }, position: at },
	];
	const stopsAtWait = (raw: Raw): void => {
		const result = traceWorkflow({ definition: parsed(raw) });
		expect(result.end).toMatchObject({ kind: 'cannot-tell', nodeId: 'wait', code: 'ANSWER_NEEDED' });
		expect(result.undecided.map((item) => item.nodeId)).toEqual(['wait']);
		expect(result.visits.some((visit) => visit.nodeId === 'done' || visit.nodeId === 'note')).toBe(false);
	};

	it('stops at a wait outside a repeat that has interrupted only from defaults.any, where it used to walk through', () => {
		stopsAtWait({ schema: WORKFLOW_SCHEMA, name: 'Wait', inputs: [], nodes: nodes(false), edges: [edge('start', 'pick'), edge('pick', 'wait'), edge('wait', 'done')], defaults: { any: { interrupted: 'note' } } });
	});

	it('stops at a wait inside a repeat whose group has an interrupted way, drawn or from its defaults', () => {
		const base = [edge('start', 'pick'), edge('pick', 'loop'), edge('loop', 'done', 'done')];
		stopsAtWait({ schema: WORKFLOW_SCHEMA, name: 'Wait', inputs: [], nodes: nodes(true), edges: [...base, edge('loop', 'note', 'interrupted')] });
		stopsAtWait({ schema: WORKFLOW_SCHEMA, name: 'Wait', inputs: [], nodes: nodes(true), edges: base, defaults: { kinds: { repeat: { interrupted: 'note' } } } });
	});
});
