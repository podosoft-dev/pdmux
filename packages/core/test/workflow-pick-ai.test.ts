import { describe, expect, it } from 'vitest';
import { parseWorkflow } from '../src/workflow-definition.js';

type Json = Record<string, unknown>;
const node = (id: string, type: string, config: Json = {}): Json => ({ id, type, position: { x: 0, y: 0 }, config });
/** What is wrong with a pick of `pick` followed by a start of `start`: `field CODE` for each. */
const refused = (pick: Json, start: Json): string[] => {
	const parsed = parseWorkflow({
		schema: 'pdmux.workflow/v1', name: 'Flow', inputs: [],
		nodes: [node('t', 'trigger.manual'), node('pick', 'session.pick', { want: 'shell', ...pick }), node('go', 'agent.start', start)],
		edges: [{ id: 'a', from: 't', to: 'pick', when: 'success' }, { id: 'b', from: 'pick', to: 'go', when: 'success' }],
	});
	return parsed.ok ? [] : parsed.issues.map(({ path, code }) => `${path.replace(/^nodes\[(\d)\]\.config\./, '$1.')} ${code}`);
};

describe('[TC-PDAUTO-820] a pick that chooses an AI by name', () => {
	it('[TC-PDAUTO-820] lets its start leave the program out, and orders by what the accounts have left', () => {
		expect(refused({ ai: 'hard', order: 'mostRemaining' }, { permissionMode: 'plan' })).toEqual([]);
		expect(refused({ ai: 'hard' }, { program: 'claude', model: 'opus' })).toEqual([]);
	});

	it('[TC-PDAUTO-820] names no program beside it, takes an empty shell, and its name is a plain word', () => {
		expect(refused({ ai: 'hard', program: 'claude' }, {})).toEqual(['1.program PICK_AI_AND_PROGRAM']);
		expect(refused({ ai: 'hard', want: 'idle' }, {})).toEqual(['1.ai PICK_AI_SHELL_ONLY']);
		expect(refused({ ai: 'Hard one' }, {})).toEqual(['1.ai FIELD_INVALID']);
	});

	it('[TC-PDAUTO-820] a start with a model and no program is refused', () => {
		expect(refused({ ai: 'hard' }, { model: 'opus', effort: 'high' })).toEqual(['2.model START_AI_SETTING', '2.effort START_AI_SETTING']);
	});

	it('[TC-PDAUTO-735] a start without a program is refused as before where its own pick chooses none', () => {
		expect(refused({}, {})).toEqual(['2.program FIELD_REQUIRED']);
		const two = parseWorkflow({
			schema: 'pdmux.workflow/v1', name: 'Flow', inputs: [],
			nodes: [node('t', 'trigger.manual'), node('ai', 'session.pick', { want: 'shell', ai: 'hard' }), node('own', 'session.pick', { want: 'shell' }), node('go', 'agent.start', { session: 'own' })],
			edges: [['t', 'ai'], ['ai', 'own'], ['own', 'go']].map(([from, to], n) => ({ id: `e${n}`, from, to, when: 'success' })),
		});
		expect(two.ok ? [] : two.issues).toEqual([{ path: 'nodes[3].config.program', code: 'FIELD_REQUIRED', message: 'program is required', nodeId: 'go' }]);
	});
});
