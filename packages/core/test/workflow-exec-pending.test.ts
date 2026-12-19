import { describe, expect, it } from 'vitest';
import { EXEC_PENDING_EVERY_SEC, EXEC_PENDING_LIMIT_MINUTES, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowIssue, type WorkflowNode } from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '11111111-1111-4111-8111-111111111111';
const PENDING = { exitCodes: [75], everySec: 60, limitMinutes: 240 };

function saved(retry: unknown, node: Record<string, unknown> = {}): { node?: WorkflowNode; issues: WorkflowIssue[] } {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Wait',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'go', type: 'host.exec', config: { hostId: HOST, command: 'go' }, position: at, ...node, retry },
		],
		edges: [{ id: 'e1', from: 'start', to: 'go', when: 'success' }],
	});
	return parsed.ok ? { node: parsed.definition.nodes[1], issues: [] } : { issues: parsed.issues };
}
const refusal = (pending: unknown, node: Record<string, unknown> = {}): string => {
	const { issues } = saved({ pending }, node);
	expect(issues.map((issue) => [issue.code, issue.path])).toEqual([['FIELD_INVALID', 'nodes[1].retry.pending']]);
	return issues[0]?.message ?? '';
};

describe('retry.pending, the exit codes that mean "not finished yet"', () => {
	it('[TC-PDAUTO-490] is kept as written, alone or beside the two counts, which stay together without it', () => {
		expect(saved({ pending: PENDING }).node?.retry).toEqual({ pending: PENDING });
		expect(saved({ attempts: 2, pending: PENDING }).node?.retry).toEqual({ attempts: 2, pending: PENDING });
		expect(saved({ attempts: 2, delayMs: 5_000, pending: { ...PENDING, exitCodes: [75, 3, 75] } }).node?.retry).toEqual({ attempts: 2, delayMs: 5_000, pending: { ...PENDING, exitCodes: [75, 3] } });
		expect(saved({ attempts: 2, delayMs: 5_000 }).node?.retry).toEqual({ attempts: 2, delayMs: 5_000 });
		for (const retry of [{}, { attempts: 2 }, { delayMs: 5_000 }]) expect(saved(retry).issues[0]?.message).toBe('retry is { attempts: 0..10, delayMs: 0..3600000 }');
		for (const retry of [{ attempts: 11, pending: PENDING }, { delayMs: -1, pending: PENDING }]) expect(saved(retry).issues.map((issue) => issue.path)).toEqual(['nodes[1].retry']);
	});

	it('[TC-PDAUTO-490] has bounds, and takes both ends of them', () => {
		const { min, max } = EXEC_PENDING_EVERY_SEC;
		const minutes = EXEC_PENDING_LIMIT_MINUTES;
		expect([min, max, minutes.min, minutes.max]).toEqual([30, 3_600, 1, 10_080]);
		for (const pending of [{ exitCodes: [1], everySec: min, limitMinutes: minutes.min }, { exitCodes: [255, 1, 2, 3, 4, 5, 6, 7], everySec: max, limitMinutes: minutes.max }]) expect(saved({ pending }).issues).toEqual([]);
		const wrong: unknown[] = [
			null, [], {}, { ...PENDING, everySec: min - 1 }, { ...PENDING, everySec: max + 1 }, { ...PENDING, everySec: 60.5 }, { ...PENDING, limitMinutes: 0 }, { ...PENDING, limitMinutes: minutes.max + 1 },
			{ ...PENDING, exitCodes: [] }, { ...PENDING, exitCodes: 75 }, { ...PENDING, exitCodes: [256] }, { ...PENDING, exitCodes: [-1] }, { ...PENDING, exitCodes: ['75'] }, { ...PENDING, exitCodes: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, { ...PENDING, times: 3 },
		];
		for (const pending of wrong) expect(refusal(pending), JSON.stringify(pending)).toMatch(/^retry\.pending is \{ exitCodes: 1 to 8 codes from 1 to 255, everySec: 30\.\.3600, limitMinutes: 1\.\.10080 \}$/);
		expect(refusal({ ...PENDING, everySec: 61, limitMinutes: 1 })).toMatch(/limitMinutes is over before that/);
	});

	it('[TC-PDAUTO-491] refuses code 0, a code one of the outcomes is taken by, and a step that has no exit code', () => {
		expect(refusal({ ...PENDING, exitCodes: [75, 0] })).toMatch(/Exit code 0/);
		const outcomes = (when: Record<string, unknown>): Record<string, unknown> => ({ config: { hostId: HOST, command: 'go', outcomes: [{ name: 'other', when: { exit: 9 } }, { name: 'stale', when }] } });
		for (const when of [{ exit: 75 }, { exit: [2, 75] }, { exit: 75, match: '^x' }]) expect(refusal(PENDING, outcomes(when)), JSON.stringify(when)).toMatch(/^Outcome stale is taken by an exit code that retry\.pending lists too/);
		expect(saved({ pending: PENDING }, outcomes({ exit: 2 })).issues).toEqual([]);
		for (const node of [{ type: 'delay', config: { ms: 1_000 } }, { type: 'notify', config: { title: 'x' } }, { type: 'agent.judge', config: { hostId: HOST, prompt: 'x', choices: [{ id: 'a', description: 'a' }, { id: 'b', description: 'b' }] } }]) {
			expect(refusal(PENDING, node)).toMatch(/Only a command \(host\.exec\)/);
		}
	});
});
