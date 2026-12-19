import { describe, expect, it } from 'vitest';
import { emptyInputRule, parseWorkflow, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA } from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '11111111-1111-4111-8111-111111111111';
const flow = (config: Record<string, unknown>, extra: Record<string, unknown> = {}, more: Array<Record<string, unknown>> = [], edges: Array<[string, string]> = [['start', 'work']]) => ({
	schema: WORKFLOW_SCHEMA, name: 'Run', inputs: [],
	nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, { id: 'work', type: 'agent.run', config: { hostId: HOST, prompt: 'Fix it', timeLimitMinutes: 60, ...config }, position: at }, ...more.map((node) => ({ position: at, ...node }))],
	edges: edges.map(([from, to], index) => ({ id: `e${index}`, from, to, when: 'success' })), ...extra,
});
const codes = (raw: unknown): string[] => {
	const read = parseWorkflow(raw);
	return read.ok ? [] : read.issues.map((issue) => issue.code);
};

describe('agent.run in a definition', () => {
	it('[TC-PDAUTO-386] takes a host or a session, a prompt and a time limit of 1 to 240 minutes', () => {
		expect(codes(flow({}))).toEqual([]);
		expect(codes(flow({ timeLimitMinutes: 240 }))).toEqual([]);
		for (const bad of [{ timeLimitMinutes: undefined }, { timeLimitMinutes: 241 }, { timeLimitMinutes: 0 }, { prompt: undefined }, { tools: 'Bash' }, { permissionMode: 'planBypass' }]) {
			expect(codes(JSON.parse(JSON.stringify(flow(bad)))).length, JSON.stringify(bad)).toBeGreaterThan(0);
		}
		expect(codes(JSON.parse(JSON.stringify(flow({ hostId: undefined }))))).toContain('SESSION_REF_REQUIRED');
	});

	it('[TC-PDAUTO-385] a mode that asks before nothing is saved only with allowBypass', () => {
		expect(codes(flow({ permissionMode: 'bypass' }))).toContain('BYPASS_NOT_ALLOWED');
		expect(codes(flow({ permissionMode: 'bypass' }, { allowBypass: true }))).toEqual([]);
		expect(codes(flow({ permissionMode: 'acceptEdits' }))).toEqual([]);
	});

	it('[TC-PDAUTO-386] a clean-up refuses it by name, and an empty folder input stops it', () => {
		const cleanup = [{ id: 'clean', type: 'cleanup.start', config: {} }, { id: 'after', type: 'agent.run', config: { hostId: HOST, prompt: 'x', timeLimitMinutes: 5 } }];
		const read = parseWorkflow(flow({}, {}, cleanup, [['start', 'work'], ['clean', 'after']]));
		expect(read.ok ? '' : read.issues.map((issue) => issue.message).join()).toContain('agent.run is not one of them');
		expect(emptyInputRule('agent.run', 'cwd', '{{ inputs.folder }}')).toBe('any');
		expect(WORKFLOW_NODE_TYPES['agent.run']?.trigger).toBe(false);
	});
});
