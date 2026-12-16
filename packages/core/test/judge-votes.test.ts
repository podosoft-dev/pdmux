import { describe, expect, it } from 'vitest';
import { judgeLeader, judgeOutcome, judgeSettled, judgeVoteRule, parseWorkflow, readableOutput, traceWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

type Raw = Record<string, unknown>;
const ready = { id: 'ready', description: 'Go on' };
const hold = { id: 'hold', description: 'Stop' };
const later = { id: 'later', description: 'Not now' };
const needsAll = judgeVoteRule({ votes: 3, undecided: 'hold', choices: [{ ...ready, unanimous: true }, hold] });
const plain = judgeVoteRule({ votes: 3, undecided: 'later', choices: [ready, hold, later] });

describe('what several answers come to', () => {
	it('[TC-PDFLOW-896] [TC-PDFLOW-897] a choice that needs every answer, with and without it', () => {
		expect(judgeOutcome(['ready', 'ready', 'ready'], needsAll)).toBe('ready');
		for (const answers of [['hold', 'ready', 'ready'], ['ready', 'hold', 'ready'], ['ready', 'ready', 'hold']]) expect(judgeOutcome(answers, needsAll)).toBe('hold');
	});

	it('[TC-PDFLOW-898] the most frequent answer, and the undecided choice when two are level', () => {
		expect(judgeOutcome(['hold', 'ready', 'hold'], plain)).toBe('hold');
		expect(judgeOutcome(['hold', 'ready'], plain)).toBe('later');
		expect(judgeOutcome(['hold', 'ready', 'later'], plain)).toBe('later');
		expect(judgeLeader(['hold', 'ready', 'hold'])).toBe('hold');
		expect(judgeLeader(['hold', 'ready'])).toBeNull();
		expect(judgeLeader([])).toBeNull();
	});

	it('[TC-PDFLOW-899] settled when, and only when, every way to go on ends the same', () => {
		expect(judgeSettled(['hold'], 2, needsAll)).toBe(true);
		expect(judgeSettled(['ready', 'ready'], 1, needsAll)).toBe(false);
		expect(judgeSettled(['ready', 'ready'], 1, plain)).toBe(true);
		expect(judgeSettled(['ready', 'hold'], 1, plain)).toBe(false);
		expect(judgeSettled([], 3, plain)).toBe(false);
		// Two to none of five can still come out level with two others, or lose to three.
		expect(judgeSettled(['ready', 'ready'], 3, plain)).toBe(false);
		expect(judgeSettled(['ready', 'ready', 'ready'], 2, plain)).toBe(true);
	});

	it('[TC-PDFLOW-899] the largest judge there can be is counted at once', () => {
		const choices = Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, description: 'x' }));
		expect(judgeSettled(['c1'], 4, judgeVoteRule({ votes: 5, undecided: 'c0', choices }))).toBe(false);
	});
});

const at = { x: 0, y: 0 };
const flow = (config: Raw): Raw => ({
	schema: WORKFLOW_SCHEMA, name: 'Votes', inputs: [],
	nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, { id: 'judge', type: 'agent.judge', config: { hostId: '11111111-1111-4111-8111-111111111111', prompt: 'Ready?', choices: [ready, hold], ...config }, position: at }],
	edges: [{ id: 'e', from: 'start', to: 'judge', when: 'success' }],
});
const refused = (config: Raw): [string, string][] => {
	const parsed = parseWorkflow(flow(config));
	return parsed.ok ? [] : parsed.issues.map((issue): [string, string] => [issue.code, issue.path.replace('nodes[1].config.', '')]);
};

describe('what a definition may say of votes', () => {
	it('[TC-PDFLOW-905] more than one answer needs the choice for when they decide nothing', () => {
		expect(refused({ votes: 2 })).toEqual([['JUDGE_UNDECIDED_REQUIRED', 'undecided']]);
		expect(refused({ votes: 2, undecided: 'hold' })).toEqual([]);
	});

	it('[TC-PDFLOW-906] which is one of the choices, and not one that needs every answer', () => {
		expect(refused({ votes: 3, undecided: 'nobody' })).toEqual([['JUDGE_UNDECIDED_INVALID', 'undecided']]);
		expect(refused({ votes: 3, undecided: 'ready', choices: [{ ...ready, unanimous: true }, hold] })).toEqual([['JUDGE_UNDECIDED_INVALID', 'undecided']]);
		expect(refused({ votes: 3, undecided: 'hold', choices: [{ ...ready, unanimous: true }, hold] })).toEqual([]);
	});

	it('[TC-PDFLOW-907] neither is for a judge that asks once', () => {
		for (const votes of [{}, { votes: 1 }]) {
			expect(refused({ ...votes, undecided: 'hold' })).toEqual([['FIELD_INVALID', 'undecided']]);
			expect(refused({ ...votes, choices: [{ ...ready, unanimous: true }, hold] })).toEqual([['FIELD_INVALID', 'choices[0].unanimous']]);
			expect(refused(votes)).toEqual([]);
		}
		expect(refused({ votes: 2, undecided: 'hold', choices: [{ ...ready, unanimous: false }, hold] })).toEqual([['FIELD_INVALID', 'choices[0].unanimous']]);
	});

	it('[TC-PDFLOW-908] one to five, whole', () => {
		for (const votes of [0, 6, 2.5, '3', -1, null]) expect(refused({ votes, undecided: 'hold' }), String(votes)).toEqual([['FIELD_INVALID', 'votes']]);
		for (const votes of [2, 3, 4, 5]) expect(refused({ votes, undecided: 'hold' })).toEqual([]);
	});
});

describe('what others see of it', () => {
	it('[TC-PDFLOW-910] a trace chooses nothing and says how often it would ask', () => {
		const raw = flow({ votes: 3, undecided: 'hold' });
		(raw.nodes as Raw[]).push({ id: 'go', type: 'delay', config: { ms: 1000 }, position: at });
		(raw.edges as Raw[]).push({ id: 'e2', from: 'judge', to: 'go', when: 'ready' });
		const parsed = parseWorkflow(raw);
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const traced = traceWorkflow({ definition: parsed.definition, inputs: {} });
		const visit = traced.visits.find((one) => one.nodeId === 'judge')!;
		expect(visit.branch).toBeNull();
		expect(visit.inputs).toContainEqual({ field: 'votes', value: '3', kind: 'fixed' });
		expect(traced.undecided).toEqual([expect.objectContaining({ nodeId: 'judge' })]);
	});

	it('[TC-PDFLOW-909] no other step reads a single answer, whether the step was decided or not', () => {
		const votes = [{ choice: 'ready', reason: 'Text a model wrote' }];
		expect(readableOutput('agent.judge', { choice: 'ready', reason: 'x', costUsd: 1, votes })).toEqual({ choice: 'ready', reason: 'x', costUsd: 1 });
		expect(readableOutput('agent.judge', { votes, costUsd: 1, failure: { exitCode: 1 } })).toEqual({ costUsd: 1, failure: { exitCode: 1 } });
		expect(readableOutput('agent.judge', { choice: 'ready', previousAttempts: [{ code: 'JUDGE_FAILED', votes }] })).toEqual({ choice: 'ready', previousAttempts: [{ code: 'JUDGE_FAILED' }] });
	});

	it('[TC-PDAUTO-178] nor the answer of a failed one, where the engine keeps it until the step is settled by it', () => {
		const said = { ok: false, code: 'JUDGE_FAILED', message: 'The CLI failed', costUsd: 1, durationMs: 5 };
		const verdict = { ...said, failure: { exitCode: 1, answer: { choice: 'ready', reason: 'Text a model wrote' } } };
		expect(readableOutput('agent.judge', { verdict })).toEqual({ verdict: { ...said, failure: { exitCode: 1 } } });
	});
});
