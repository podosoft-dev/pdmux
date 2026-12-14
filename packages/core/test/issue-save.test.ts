import { describe, expect, it } from 'vitest';
import { ISSUE_SAVE_LIMITS, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowIssue } from '../src/index.js';

const at = { x: 0, y: 0 };

function flow(get: Record<string, unknown>, pick = true): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Save',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			...(pick ? [{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at }] : []),
			{ id: 'get', type: 'issue.get', config: { connection: 'github', issue: 'acme/app#1', ...get }, position: at },
		],
		edges: pick
			? [{ id: 'e1', from: 'start', to: 'pick', when: 'success' }, { id: 'e2', from: 'pick', to: 'get', when: 'success' }]
			: [{ id: 'e1', from: 'start', to: 'get', when: 'success' }],
	};
}

const issues = (value: unknown): WorkflowIssue[] => {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues;
};
const codes = (value: unknown): string[] => issues(value).map((issue) => `${issue.code} ${issue.path}`);
const get = (path: string): string => `nodes[2].config.${path}`;

describe('[TC-PDFLOW-238] issue.get takes a save block and a session, and a definition without them is unchanged', () => {
	it('[TC-PDFLOW-238] accepts every setting within its range, each optional, and a definition with neither', () => {
		expect(issues(flow({}, false))).toEqual([]);
		expect(issues(flow({ comments: 3, attachments: true }, false))).toEqual([]);
		expect(issues(flow({ save: {} }))).toEqual([]);
		expect(issues(flow({ save: { folder: 'notes/{{ inputs.who }}/{{ trigger.id }}', attachments: true, maxFileMiB: 25, maxFiles: 50 } }))).toEqual([]);
		expect(issues(flow({ save: { maxFileMiB: ISSUE_SAVE_LIMITS.maxFileMiB.min, maxFiles: ISSUE_SAVE_LIMITS.maxFiles.min } }))).toEqual([]);
	});

	it('[TC-PDFLOW-239] refuses a folder that is not relative to the home folder, a limit out of range and an unknown key', () => {
		for (const folder of ['/etc', 'a/../b', '..', 'a//b', 'a\\b', 'C:/x', '', 'x'.repeat(ISSUE_SAVE_LIMITS.folder + 1)]) {
			expect(codes(flow({ save: { folder } })), folder).toEqual([`FIELD_INVALID ${get('save.folder')}`]);
		}
		expect(codes(flow({ save: { maxFileMiB: 26 } }))).toEqual([`FIELD_INVALID ${get('save.maxFileMiB')}`]);
		expect(codes(flow({ save: { maxFileMiB: 0 } }))).toEqual([`FIELD_INVALID ${get('save.maxFileMiB')}`]);
		expect(codes(flow({ save: { maxFiles: 51 } }))).toEqual([`FIELD_INVALID ${get('save.maxFiles')}`]);
		expect(codes(flow({ save: { maxFiles: 1.5 } }))).toEqual([`FIELD_INVALID ${get('save.maxFiles')}`]);
		expect(codes(flow({ save: { attachments: 'yes' } }))).toEqual([`FIELD_INVALID ${get('save.attachments')}`]);
		expect(codes(flow({ save: 'notes' }))).toEqual([`FIELD_INVALID ${get('save')}`]);
		expect(issues(flow({ save: { replace: true } })).length).toBe(1);
	});

	it('[TC-PDFLOW-240] needs a session to save to, named as the other session steps name theirs, and a session only to save', () => {
		expect(codes(flow({ save: {} }, false))).toEqual([`SESSION_REF_REQUIRED ${get('session')}`.replace('nodes[2]', 'nodes[1]')]);
		expect(issues(flow({ save: {}, session: 'pick' }))).toEqual([]);
		expect(codes(flow({ save: {}, session: 'get' }))).toEqual([`SESSION_REF_INVALID ${get('session')}`]);
		expect(codes(flow({ session: 'pick' }))).toEqual([`FIELD_INVALID ${get('session')}`]);
	});
});

describe('[TC-PDFLOW-241] a workflow that saves exports and imports unchanged', () => {
	it('[TC-PDFLOW-241] the document survives a trip through JSON with its save block and session, and still passes the same checks', () => {
		const doc = flow({ session: 'pick', save: { folder: 'notes/{{ inputs.who }}', attachments: true, maxFileMiB: 5, maxFiles: 7 } });
		const again = JSON.parse(JSON.stringify(doc)) as unknown;
		expect(again).toEqual(doc);
		const parsed = parseWorkflow(again);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			const node = parsed.definition.nodes.find((candidate) => candidate.id === 'get');
			expect(node?.config.save).toEqual({ folder: 'notes/{{ inputs.who }}', attachments: true, maxFileMiB: 5, maxFiles: 7 });
			expect(node?.config.session).toBe('pick');
		}
	});
});
