import { describe, expect, it } from 'vitest';

import { parseWorkflow, planRunContinue, WORKFLOW_SCHEMA } from '../src/index';

/** An `agent.run` that goes on in the conversation of an earlier one (`resume`): what a save takes, and what it needs to go on from. */
const HOST = '11111111-1111-4111-8111-111111111111';
type Json = Record<string, unknown>;
const run = (id: string, config: Json = {}, over: Json = {}): Json => ({ id, type: 'agent.run', config: { prompt: 'Work', timeLimitMinutes: 60, ...config }, position: { x: 0, y: 0 }, ...over });
const plan = run('plan', { hostId: HOST, cwd: 'app', permissionMode: 'plan' });
const flow = (nodes: Json[], edges: Array<[string, string, string?]>): Json => ({
	schema: WORKFLOW_SCHEMA, name: 'Plan, then work', inputs: [],
	nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: { x: 0, y: 0 } }, ...nodes],
	edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? 'success' })),
});
const codes = (raw: Json): Array<[string, string]> => {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues.map((issue) => [issue.code, issue.path.replace(/^nodes\[\d+\]\.config\.?/, '')]);
};

describe('resume on an agent.run', () => {
	it('[TC-PDAUTO-528] names an agent.run before it and nothing of where: also past an approval, a failure and another resumed step', () => {
		const ask = { id: 'ask', type: 'approval', config: { title: 'Go?', options: [{ id: 'go', label: 'Go' }, { id: 'stop', label: 'Stop' }] }, position: { x: 0, y: 0 } };
		expect(codes(flow([plan, ask, run('work', { resume: 'plan' }), run('finish', { resume: 'work' })], [['start', 'plan'], ['plan', 'ask'], ['ask', 'work', 'go'], ['work', 'finish']]))).toEqual([]);
		expect(codes(flow([plan, run('work', { resume: 'plan' })], [['start', 'plan'], ['plan', 'work', 'failure']]))).toEqual([]);
	});

	it('[TC-PDAUTO-528] refuses a host, a session or a folder beside it', () => {
		const pick = { id: 'pick', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: { x: 0, y: 0 } };
		for (const [key, value] of [['hostId', HOST], ['session', 'pick'], ['cwd', 'other']] as const) {
			expect(codes(flow([pick, plan, run('work', { resume: 'plan', [key]: value })], [['start', 'pick'], ['pick', 'plan'], ['plan', 'work']])), key).toEqual([['AGENT_RUN_RESUME_PLACE', key]]);
		}
	});

	it('[TC-PDAUTO-528] refuses what is no agent.run before it, itself and what is no name at all', () => {
		const command = { id: 'command', type: 'host.exec', config: { hostId: HOST, command: 'x' }, position: { x: 0, y: 0 } };
		const beside = flow([plan, run('work', { resume: 'plan' })], [['start', 'plan'], ['start', 'work']]);
		expect(codes(beside)).toEqual([['AGENT_RUN_RESUME_INVALID', 'resume']]);
		for (const resume of ['command', 'work', 'nothing', 'later']) {
			expect(codes(flow([command, run('work', { resume }), run('later', { hostId: HOST })], [['start', 'command'], ['command', 'work'], ['work', 'later']])), resume).toEqual([['AGENT_RUN_RESUME_INVALID', 'resume']]);
		}
		// ⚠ NO CONVERSATION'S ID, NOT EVEN IN A TEMPLATE: it could be anybody's.
		for (const resume of ['{{ inputs.talk }}', '--fork-session', 7]) expect(codes(flow([plan, run('work', { resume })], [['start', 'plan'], ['plan', 'work']])).map(([code]) => code), String(resume)).toContain('FIELD_INVALID');
	});

	it('[TC-PDAUTO-528] the same step of a repeat group, and one before the group', () => {
		const group = { id: 'again', type: 'repeat', config: { max: 2 }, position: { x: 0, y: 0 } };
		const raw = flow([plan, group, run('first', { hostId: HOST }, { group: 'again' }), run('second', { resume: 'first' }, { group: 'again' }), run('third', { resume: 'plan' }, { group: 'again' })], [['start', 'plan'], ['plan', 'again'], ['first', 'second'], ['second', 'third']]);
		expect(codes(raw).filter(([code]) => code.startsWith('AGENT_RUN'))).toEqual([]);
	});

	it('[TC-PDAUTO-528] a run can be continued from it without a session: it works on the host of the step it names', () => {
		const parsed = parseWorkflow(flow([{ id: 'pick', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: { x: 0, y: 0 } }, run('plan', { session: 'pick' }), run('work', { resume: 'plan' })], [['start', 'pick'], ['pick', 'plan'], ['plan', 'work']]));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const step = (nodeId: string, status = 'succeeded') => ({ nodeId, status, branch: status === 'succeeded' ? 'success' : null, output: {}, pass: 0 });
		const planned = planRunContinue(parsed.definition, { status: 'failed', inputs: {}, trigger: null, steps: [step('start'), step('pick'), step('plan'), step('work', 'failed')] } as unknown as Parameters<typeof planRunContinue>[1], 'work');
		expect(planned).toMatchObject({ ok: true, carried: expect.arrayContaining(['plan']), sessionNode: null });
	});
});
