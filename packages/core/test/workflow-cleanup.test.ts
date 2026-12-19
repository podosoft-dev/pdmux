import { describe, expect, it } from 'vitest';
import {
	cleanupEntryOf,
	cleanupGraph,
	cleanupKindRefusal,
	cleanupLimitMs,
	cleanupNodeIds,
	cleanupRunsAfter,
	edgeConditions,
	parseWorkflow,
	planRunContinue,
	renderTemplate,
	workflowFrontier,
	WORKFLOW_SCHEMA,
	type StepState,
	type WorkflowDefinition,
	type WorkflowIssue,
} from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '00000000-0000-4000-8000-000000000001';

/** Build, then test; when the run fails or is cancelled, reset the build host and say so. */
function withCleanup(): Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] } {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Build',
		inputs: [{ key: 'branch', label: 'Branch', type: 'string', required: true }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'build', type: 'host.exec', config: { hostId: HOST, command: 'make' }, position: at },
			{ id: 'tests', type: 'host.exec', config: { hostId: HOST, command: 'make', args: ['check'] }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: { when: 'both', timeoutSec: 120 }, position: at },
			{ id: 'reset', type: 'host.exec', config: { hostId: HOST, command: 'git', args: ['checkout', '{{ inputs.branch }}'] }, position: at },
			{ id: 'said', type: 'notify', config: { title: 'Reset after {{ end.status }}', message: '{{ end.nodeId }}: {{ end.message }} ({{ nodes.build.output.exitCode }})' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'build', when: 'success' },
			{ id: 'e2', from: 'build', to: 'tests', when: 'success' },
			{ id: 'c1', from: 'clean', to: 'reset', when: 'success' },
			{ id: 'c2', from: 'reset', to: 'said', when: 'success' },
		],
	};
}

function issuesOf(value: unknown): WorkflowIssue[] {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues;
}

function codes(value: unknown): string[] {
	return issuesOf(value).map((issue) => issue.code);
}

function changed(change: (definition: ReturnType<typeof withCleanup>) => void): ReturnType<typeof withCleanup> {
	const definition = withCleanup();
	change(definition);
	return definition;
}

const node = (definition: ReturnType<typeof withCleanup>, id: string): Record<string, unknown> & { config: Record<string, unknown> } =>
	definition.nodes.find((candidate) => candidate.id === id) as Record<string, unknown> & { config: Record<string, unknown> };

describe('[TC-PDFLOW-080] a workflow holds at most one clean-up, a graph of its own after the end', () => {
	it('parses a clean-up whose steps read the inputs, the run’s steps and how it ended', () => {
		const parsed = parseWorkflow(withCleanup());
		expect(parsed.ok, JSON.stringify(issuesOf(withCleanup()))).toBe(true);
		const definition = (parsed as { definition: WorkflowDefinition }).definition;
		expect(cleanupEntryOf(definition)?.id).toBe('clean');
		expect([...cleanupNodeIds(definition)].sort()).toEqual(['clean', 'reset', 'said']);
		expect(edgeConditions({ type: 'cleanup.start', config: {} })).toEqual(['success']);
	});

	it('refuses a second clean-up, an edge into one and an edge joining the two graphs', () => {
		expect(codes(changed((d) => d.nodes.push({ id: 'again', type: 'cleanup.start', config: {}, position: at })))).toContain('CLEANUP_MULTIPLE');
		expect(codes(changed((d) => d.edges.push({ id: 'x', from: 'tests', to: 'clean', when: 'success' })))).toContain('CLEANUP_NOT_ROOT');
		// A step both graphs reach has an edge in from each; either one is the join, so both are named.
		const crossing = (extra: Record<string, unknown>): string[] =>
			issuesOf(changed((d) => d.edges.push(extra))).filter((issue) => issue.code === 'CLEANUP_CROSSES').map((issue) => String(issue.edgeId));
		expect(crossing({ id: 'x', from: 'tests', to: 'reset', when: 'success' })).toContain('x');
		expect(crossing({ id: 'y', from: 'said', to: 'tests', when: 'success' })).toContain('y');
		expect(codes(withCleanup())).toEqual([]);
		// A clean-up of its own is not an orphan; a node neither graph reaches still is.
		expect(codes(changed((d) => d.nodes.push({ id: 'lost', type: 'delay', config: { ms: 1_000 }, position: at })))).toEqual(['ORPHAN']);
	});

	it('refuses an approval or a session step after the entry, in a sentence that says what to do instead', () => {
		const asked = issuesOf(changed((d) => {
			d.nodes.push({ id: 'ok', type: 'approval', config: { title: 'Fine?', options: [{ id: 'y', label: 'Yes' }] }, position: at });
			d.edges.push({ id: 'c3', from: 'said', to: 'ok', when: 'success' });
		})).find((issue) => issue.code === 'CLEANUP_KIND');
		expect(asked).toMatchObject({ nodeId: 'ok', path: 'nodes[6].type' });
		expect(asked?.message).toMatch(/cannot ask a person.*Use notify/);
		const typed = issuesOf(changed((d) => {
			d.nodes.push({ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at }, { id: 'type', type: 'agent.prompt', config: { text: 'stop' }, position: at });
			d.edges.push({ id: 'c3', from: 'said', to: 'pick', when: 'success' }, { id: 'c4', from: 'pick', to: 'type', when: 'success' });
		}));
		expect(typed.filter((issue) => issue.code === 'CLEANUP_KIND').map((issue) => issue.nodeId)).toEqual(['pick', 'type']);
		expect(typed.find((issue) => issue.nodeId === 'type')?.message).toMatch(/cannot use a session.*host\.exec with hostId/);
		// No second, less useful complaint about which pick the session step works on.
		expect(typed.map((issue) => issue.code)).not.toContain('SESSION_REF_REQUIRED');
		expect(cleanupKindRefusal('issue.get')).toMatch(/issue\.get is not one of them/);
		// issue.update is allowed: a clean-up puts an issue's status back (TC-PDFLOW-163).
		for (const kind of ['host.exec', 'http.request', 'notify', 'condition', 'delay', 'issue.update']) expect(cleanupKindRefusal(kind), kind).toBeNull();
	});

	it('[TC-PDAUTO-506] takes a pick of the run in the place of a host, and nothing that a trigger could choose', () => {
		const onPick = (config: Record<string, unknown>): string[] => codes(changed((d) => {
			d.nodes.push({ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at });
			d.edges.push({ id: 'e3', from: 'tests', to: 'pick', when: 'success' });
			node(d, 'reset').config = { command: 'git', ...config };
		}));
		expect(onPick({ session: 'pick' })).toEqual([]);
		expect(onPick({})).toEqual(['CLEANUP_HOST_REQUIRED']);
		// Not a pick, not there, or one of the clean-up's own steps.
		for (const session of ['build', 'nowhere', 'said']) expect(onPick({ session }), session).toEqual(['SESSION_REF_INVALID']);
		expect(onPick({ session: 'pick', hostId: HOST })).toEqual(['FIELD_INVALID']);
		for (const config of [{ hostId: '{{ inputs.branch }}' }, { session: '{{ inputs.branch }}' }]) expect(onPick(config), JSON.stringify(config)).not.toEqual([]);
	});

	it('asks a clean-up command for its host, and keeps end to the clean-up', () => {
		const hostless = issuesOf(changed((d) => delete node(d, 'reset').config.hostId));
		expect(hostless.map((issue) => issue.code)).toEqual(['CLEANUP_HOST_REQUIRED']);
		expect(hostless[0]?.message).toMatch(/names its host \(hostId\)/);
		expect(codes(changed((d) => (node(d, 'tests').config.args = ['{{ end.code }}'])))).toEqual(['TEMPLATE_END_OUTSIDE_CLEANUP']);
		expect(codes(changed((d) => (node(d, 'said').config.title = '{{ end.reason }}'))).at(0)).toBe('TEMPLATE_UNKNOWN_END');
		// A main step does not read a clean-up step; a clean-up step reads only the clean-up steps before it.
		expect(codes(changed((d) => (node(d, 'tests').config.args = ['{{ nodes.reset.output.exitCode }}'])))).toEqual(['TEMPLATE_UNKNOWN_NODE']);
		expect(codes(changed((d) => (node(d, 'reset').config.args = ['{{ nodes.said.output.x }}'])))).toEqual(['TEMPLATE_UNKNOWN_NODE']);
		expect(codes(changed((d) => (node(d, 'clean').config.timeoutSec = 3_600)))).toEqual(['FIELD_INVALID']);
	});
});

describe('[TC-PDCOORD-079] a clean-up compares claims, by a pick of the run, and sets or releases none', () => {
	/** The run picks a session and claims; its clean-up compares what overlaps. */
	const claiming = (cleanupStep: Record<string, unknown>): ReturnType<typeof withCleanup> => changed((d) => {
		d.nodes.push(
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'claim', type: 'claim.set', config: { repo: 'acme/app', stage: 'implement' }, position: at },
			{ id: 'look', position: at, ...cleanupStep },
		);
		d.edges.push({ id: 'e3', from: 'tests', to: 'pick', when: 'success' }, { id: 'e4', from: 'pick', to: 'claim', when: 'success' }, { id: 'c3', from: 'said', to: 'look', when: 'success' });
	});

	it('takes claim.check naming the run\'s pick', () => {
		expect(codes(claiming({ type: 'claim.check', config: { session: 'pick', repo: 'acme/app', paths: ['src/**'] } }))).toEqual([]);
		expect(cleanupKindRefusal('claim.check')).toBeNull();
	});

	it('asks for the pick by name, and only a pick of the run', () => {
		const unnamed = issuesOf(claiming({ type: 'claim.check', config: {} }));
		expect(unnamed.map((issue) => [issue.code, issue.path])).toEqual([['SESSION_REF_REQUIRED', 'nodes[8].config.session']]);
		expect(unnamed[0]?.message).toMatch(/names the run's session\.pick.*no pick runs in the clean-up/);
		expect(codes(claiming({ type: 'claim.check', config: { session: 'claim' } }))).toEqual(['SESSION_REF_INVALID']);
		expect(codes(claiming({ type: 'claim.check', config: { session: 'nowhere' } }))).toEqual(['SESSION_REF_INVALID']);
		// Every clean-up step that takes a session is held to it, not only a claim step.
		expect(codes(changed((d) => (node(d, 'reset').config.session = 'build')))).toContain('SESSION_REF_INVALID');
	});

	it('refuses claim.set and claim.release, saying why', () => {
		const set = issuesOf(claiming({ type: 'claim.set', config: { session: 'pick', repo: 'acme/app', stage: 'implement' } }));
		expect(set.map((issue) => [issue.code, issue.nodeId])).toEqual([['CLEANUP_KIND', 'look']]);
		expect(set[0]?.message).toMatch(/cannot set a claim.*lease ended with the run.*claim\.check/);
		const release = issuesOf(claiming({ type: 'claim.release', config: { session: 'pick' } }));
		expect(release.map((issue) => [issue.code, issue.nodeId])).toEqual([['CLEANUP_KIND', 'look']]);
		expect(release[0]?.message).toMatch(/no claim to release.*ended with its lease.*before the clean-up started/);
	});
});

describe('[TC-PDFLOW-081] when a clean-up runs, for how long, and what a continue makes of it', () => {
	it('runs after failed or cancelled as asked, never after succeeded, within its limit', () => {
		const after = (when: unknown, status: string): boolean => cleanupRunsAfter({ config: when === undefined ? {} : { when } }, status);
		expect([after(undefined, 'failed'), after(undefined, 'cancelled'), after(undefined, 'succeeded')]).toEqual([true, true, false]);
		expect([after('failed', 'failed'), after('failed', 'cancelled')]).toEqual([true, false]);
		expect([after('cancelled', 'failed'), after('cancelled', 'cancelled'), after('both', 'succeeded')]).toEqual([false, true, false]);
		expect(cleanupLimitMs({ config: {} })).toBe(300_000);
		expect(cleanupLimitMs({ config: { timeoutSec: 120 } })).toBe(120_000);
		expect(cleanupLimitMs({ config: { timeoutSec: 99_999 } })).toBe(1_800_000);
	});

	it('is a graph of its own: the main frontier never readies it, its own frontier runs it from the entry', () => {
		const definition = (parseWorkflow(withCleanup()) as { definition: WorkflowDefinition }).definition;
		const ended = new Map<string, StepState>([['start', { phase: 'succeeded' }], ['build', { phase: 'failed' }]]);
		const main = workflowFrontier(definition, ended);
		expect(main.ready).toEqual([]);
		expect(main.unhandled).toEqual(['build']);
		const graph = cleanupGraph(definition);
		expect(graph.nodes.map((n) => n.id)).toEqual(['clean', 'reset', 'said']);
		expect(graph.edges.map((edge) => edge.id)).toEqual(['c1', 'c2']);
		expect(workflowFrontier(graph, new Map([['clean', { phase: 'succeeded' }]])).ready).toEqual(['reset']);
		expect(workflowFrontier(graph, new Map<string, StepState>([['clean', { phase: 'succeeded' }], ['reset', { phase: 'failed' }]])).unhandled).toEqual(['reset']);
		// What a clean-up step reads of the end, as the engine gives it.
		const said = definition.nodes.find((n) => n.id === 'said');
		const rendered = renderTemplate(String(said?.config.message), {
			inputs: {},
			trigger: {},
			nodes: { build: { output: { exitCode: 2 } } },
			end: { status: 'failed', code: 'EXIT_NONZERO', message: 'build: exit 2', nodeId: 'build' },
		});
		expect(rendered).toEqual({ ok: true, value: 'build: build: exit 2 (2)', emptyParts: 0 });
	});

	it('does not carry the clean-up into a continued run, nor continue from it', () => {
		const definition = (parseWorkflow(withCleanup()) as { definition: WorkflowDefinition }).definition;
		const steps = [
			{ nodeId: 'start', status: 'succeeded' },
			{ nodeId: 'build', status: 'succeeded', output: { exitCode: 0 } },
			{ nodeId: 'tests', status: 'failed' },
			{ nodeId: 'clean', status: 'succeeded' },
			{ nodeId: 'reset', status: 'succeeded' },
			{ nodeId: 'said', status: 'succeeded' },
		];
		const run = { steps, inputs: { branch: 'main' }, trigger: {} };
		expect(planRunContinue(definition, run, 'tests')).toMatchObject({ ok: true, carried: ['build'], runs: ['tests'] });
		expect(planRunContinue(definition, run, 'reset')).toMatchObject({ ok: false, code: 'NODE_IN_CLEANUP' });
	});
});
