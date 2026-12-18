import { describe, expect, it } from 'vitest';
import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowIssue } from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '11111111-1111-4111-8111-111111111111';

function flow(type: string, config: Record<string, unknown>): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Lost',
		inputs: [],
		nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, { id: 'step', type, config, position: at }],
		edges: [{ id: 'e0', from: 'start', to: 'step', when: 'success' }],
	};
}
const issuesOf = (raw: Record<string, unknown>): WorkflowIssue[] => {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues.filter((issue) => issue.path.includes('retryLost'));
};

describe('[TC-PDAUTO-414] a command says whether it may run again when its answer is lost', () => {
	it.each([true, false])('takes %s, and an exported file brings it back', (retryLost) => {
		const parsed = parseWorkflow(flow('host.exec', { hostId: HOST, command: 'check', retryLost }));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const again = parseWorkflow(JSON.parse(JSON.stringify(parsed.definition)));
		if (!again.ok) throw new Error(JSON.stringify(again.issues));
		expect(again.definition.nodes[1]?.config).toEqual({ hostId: HOST, command: 'check', retryLost });
	});

	it.each(['yes', 1, null, {}])('refuses %j', (retryLost) => {
		expect(issuesOf(flow('host.exec', { hostId: HOST, command: 'check', retryLost }))).toMatchObject([{ code: 'FIELD_INVALID', nodeId: 'step', path: 'nodes[1].config.retryLost' }]);
	});

	it.each(['agent.judge', 'agent.prompt', 'agent.answer', 'agent.stop', 'agent.task', 'http.request', 'issue.update'])('is not a setting of %s', (type) => {
		expect(issuesOf(flow(type, { retryLost: true }))).toMatchObject([{ code: 'UNKNOWN_FIELD', nodeId: 'step' }]);
	});
});
