import { describe, expect, it } from 'vitest';
import {
	AI_PROGRAM_LIMITS,
	aiProgramProblems,
	BUILTIN_PROGRAM_HINTS,
	continueNeedsConfirm,
	exitTextOf,
	parseWorkflow,
	planRunContinue,
	traceWorkflow,
	WORKFLOW_SCHEMA,
	type AiProgramSpec,
	type ContinueSourceStep,
	type WorkflowDefinition,
} from '../src/index.js';

const at = { x: 0, y: 0 };

function flow(stop: Record<string, unknown> = {}, extra: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] } = {}): Record<string, unknown> {
	const nodes = [
		{ id: 'start', type: 'trigger.manual', config: {} },
		{ id: 'pick', type: 'session.pick', config: { want: 'idle' } },
		{ id: 'stop', type: 'agent.stop', config: stop },
		{ id: 'said', type: 'notify', config: { title: 'Ended' } },
		...(extra.nodes ?? []),
	];
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Ends a session',
		inputs: [],
		nodes: nodes.map((node) => ({ position: at, ...node })),
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'stop', when: 'success' },
			{ id: 'e3', from: 'stop', to: 'said', when: 'success' },
			...(extra.edges ?? []),
		],
	};
}

function parsed(raw: Record<string, unknown>): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

function issues(raw: Record<string, unknown>): Array<{ code: string; path: string; message: string }> {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues;
}

describe('agent.stop in a definition', () => {
	it('[TC-PDFLOW-978] is refused in a clean-up, with the reason: the run has given its sessions back', () => {
		expect(issues(flow())).toEqual([]);
		const cleanup = flow({}, {
			nodes: [{ id: 'clean', type: 'cleanup.start', config: {} }, { id: 'end', type: 'agent.stop', config: { session: 'pick' } }],
			edges: [{ id: 'c1', from: 'clean', to: 'end', when: 'success' }],
		});
		const found = issues(cleanup).filter((issue) => issue.code === 'CLEANUP_KIND');
		expect(found.map((issue) => issue.path)).toEqual(['nodes[5].type']);
		expect(found[0]?.message).toContain('gives its sessions back');
	});

	it('[TC-PDFLOW-978] takes its session and the stop key, and nothing it does not know', () => {
		expect(issues(flow({ session: 'pick', interrupt: true }))).toEqual([]);
		expect(issues(flow({ graceful: true })).map((issue) => issue.path)).toEqual(['nodes[2].config.graceful']);
		expect(issues(flow({ interrupt: 'yes' })).map((issue) => issue.path)).toEqual(['nodes[2].config.interrupt']);
	});

	it('[TC-PDFLOW-982] a trace goes past it by success', () => {
		const trace = traceWorkflow({ definition: parsed(flow({}, { nodes: [{ id: 'lost', type: 'notify', config: { title: 'Not ended' } }], edges: [{ id: 'f', from: 'stop', to: 'lost', when: 'failure' }] })) });
		expect(trace.visits.map((visit) => visit.nodeId)).toEqual(['start', 'pick', 'stop', 'said']);
		expect(trace.visits.find((visit) => visit.nodeId === 'stop')).toMatchObject({ status: 'succeeded', branch: null });
	});

	it('[TC-PDFLOW-983] continuing from it asks a person first: it types into a session the old run used', () => {
		expect(continueNeedsConfirm('agent.stop')).toBe(true);
		const steps: ContinueSourceStep[] = [
			{ nodeId: 'pick', status: 'succeeded', output: { hostId: '11111111-1111-4111-8111-111111111111', sessionKey: '$1' } },
			{ nodeId: 'stop', status: 'failed' },
		];
		const plan = planRunContinue(parsed(flow()), { steps, inputs: {}, trigger: null }, 'stop');
		expect(plan).toMatchObject({ ok: true, confirm: true, sessionNode: 'pick' });
	});
});

describe('the exit command of an AI program', () => {
	const spec = (extra: Partial<AiProgramSpec> = {}): AiProgramSpec => ({
		id: 'aider', label: 'Aider', command: 'aider', modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: false, ...extra,
	});
	const problems = (exitText: string): string[] => aiProgramProblems(spec({ exitText })).filter((problem) => problem.field === 'exitText').map((problem) => problem.code);

	it('[TC-PDFLOW-984] is one line of 1 to 64 characters with no control character', () => {
		for (const good of ['/exit', 'q', ':quit now', 'schließen', '😀'.repeat(AI_PROGRAM_LIMITS.exitText)]) expect(problems(good), good).toEqual([]);
		const bad = ['', '   ', '/exit\n', '/exit\r', 'a\nb', '\u001b', '/exit\u0003', 'a b', 'x'.repeat(AI_PROGRAM_LIMITS.exitText + 1), '😀'.repeat(AI_PROGRAM_LIMITS.exitText + 1)];
		for (const text of bad) expect(problems(text), JSON.stringify(text)).toEqual(['AI_PROGRAM_EXIT_INVALID']);
	});

	it("[TC-PDFLOW-984] a definition that replaces a built-in without one keeps the built-in's", () => {
		expect(exitTextOf([spec({ id: 'claude' })], 'claude')).toBe('/exit');
		expect(exitTextOf([spec({ id: 'claude', exitText: '/bye' })], 'claude')).toBe('/bye');
		expect(exitTextOf([spec()], 'aider')).toBeNull();
		expect(exitTextOf([spec({ exitText: ':q' })], 'claude')).toBe('/exit');
	});

	it('[TC-PDFLOW-985] is built in only for the programs somebody checked', () => {
		expect(Object.fromEntries(Object.entries(BUILTIN_PROGRAM_HINTS).map(([id, hint]) => [id, hint.exitText ?? null]))).toEqual({ claude: '/exit', codex: '/quit', opencode: '/exit', gemini: '/quit' });
		expect([exitTextOf([], 'codex'), exitTextOf([], 'aider'), exitTextOf([], 'toString')]).toEqual(['/quit', null, null]);
	});

	it("[TC-PDAUTO-190] opencode and Gemini CLI have their own, and an organization's command goes before it", () => {
		expect([exitTextOf([], 'opencode'), exitTextOf([], 'gemini')]).toEqual(['/exit', '/quit']);
		const specs = [spec({ id: 'opencode', exitText: '/q' }), spec({ id: 'gemini' })];
		expect([exitTextOf(specs, 'opencode'), exitTextOf(specs, 'gemini')]).toEqual(['/q', '/quit']);
	});
});
