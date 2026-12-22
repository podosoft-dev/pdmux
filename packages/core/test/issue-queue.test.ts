import { describe, expect, it } from 'vitest';
import { ISSUE_SKIP_DEFAULT, parseWorkflow, renderTemplate, templatePaths, WORKFLOW_SCHEMA, type WorkflowIssue } from '../src/index.js';

const at = { x: 0, y: 0 };

function flow(find: Record<string, unknown>, extra: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] } = {}): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Queue',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app', ...find }, position: at },
			...(extra.nodes ?? []),
		],
		edges: [{ id: 'e1', from: 'start', to: 'find', when: 'success' }, ...(extra.edges ?? [])],
	};
}

const issues = (value: unknown): WorkflowIssue[] => {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues;
};
const codes = (value: unknown): string[] => issues(value).map((issue) => `${issue.code} ${issue.path}`);

describe('[TC-PDFLOW-161] issue.find takes a skip block, and a definition without one is unchanged', () => {
	it('[TC-PDFLOW-161] accepts held, maxAttempts and cooldownMinutes within their ranges, each optional', () => {
		expect(issues(flow({}))).toEqual([]);
		expect(issues(flow({ skip: ISSUE_SKIP_DEFAULT }))).toEqual([]);
		expect(issues(flow({ skip: {} }))).toEqual([]);
		for (const held of ['workflow', 'any', 'off']) expect(issues(flow({ skip: { held } }))).toEqual([]);
		expect(issues(flow({ skip: { maxAttempts: 1, cooldownMinutes: 0 } }))).toEqual([]);
		expect(issues(flow({ skip: { maxAttempts: 20, cooldownMinutes: 1440 } }))).toEqual([]);
	});

	it('[TC-PDFLOW-162] refuses a value outside them, an unknown key and a block that is not an object', () => {
		expect(codes(flow({ skip: { held: 'all' } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.held']);
		expect(codes(flow({ skip: { maxAttempts: 0 } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.maxAttempts']);
		expect(codes(flow({ skip: { maxAttempts: 21 } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.maxAttempts']);
		expect(codes(flow({ skip: { maxAttempts: 2.5 } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.maxAttempts']);
		expect(codes(flow({ skip: { cooldownMinutes: -1 } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.cooldownMinutes']);
		expect(codes(flow({ skip: { cooldownMinutes: 1441 } }))).toEqual(['FIELD_INVALID nodes[1].config.skip.cooldownMinutes']);
		expect(codes(flow({ skip: { retries: 2 } }))).toEqual(['UNKNOWN_FIELD nodes[1].config.skip.retries']);
		expect(codes(flow({ skip: 'workflow' }))).toEqual(['FIELD_INVALID nodes[1].config.skip']);
		expect(codes(flow({ skip: [] }))).toEqual(['FIELD_INVALID nodes[1].config.skip']);
	});
});

describe('[TC-PDFLOW-163] a clean-up can put an issue back, reading the subject and earlier outputs', () => {
	const withCleanup = (update: Record<string, unknown>): Record<string, unknown> =>
		flow({}, {
			nodes: [
				{ id: 'take', type: 'issue.update', config: { connection: 'github', issue: '{{ nodes.find.output.key }}', status: 'open', assignee: '@me' }, position: at },
				{ id: 'clean', type: 'cleanup.start', config: { when: 'both' }, position: at },
				{ id: 'back', type: 'issue.update', config: { connection: 'github', ...update }, position: at },
			],
			edges: [{ id: 'e2', from: 'find', to: 'take', when: 'found' }, { id: 'c1', from: 'clean', to: 'back', when: 'success' }],
		});

	it('[TC-PDFLOW-163] allows issue.update after cleanup.start, with the issue named by an earlier step or by the subject', () => {
		expect(issues(withCleanup({ issue: '{{ nodes.find.output.key }}', status: 'open' }))).toEqual([]);
		expect(issues(withCleanup({ issue: '{{ subject.key }}', status: 'open', comment: 'Stopped: {{ end.status }} at {{ end.nodeId }}, see {{ subject.url }}' }))).toEqual([]);
	});

	it('[TC-PDFLOW-164] allows a read in clean-up but refuses a search or an unknown subject key', () => {
		const definition = withCleanup({ issue: 'acme/app#1' });
		const back = (definition.nodes as Array<Record<string, unknown>>).find((node) => node.id === 'back')!;
		back.type = 'issue.get';
		expect(issues(definition)).toEqual([]);
		back.type = 'issue.find';
		back.config = { connection: 'github', project: 'acme/app' };
		expect(issues(definition).filter((issue) => issue.code === 'CLEANUP_KIND').map((issue) => issue.nodeId)).toEqual(['back']);
		expect(codes(withCleanup({ issue: '{{ subject.number }}', status: 'open' }))).toEqual(['TEMPLATE_UNKNOWN_SUBJECT nodes[4].config.issue']);
		expect(codes(withCleanup({ issue: '{{ subject }}', status: 'open' }))).toEqual(['TEMPLATE_SYNTAX nodes[4].config.issue']);
	});

	it('[TC-PDFLOW-165] fills {{ subject.key }} and {{ subject.url }} once the run has a subject, and names a missing one', () => {
		expect(templatePaths('{{ subject.key }} {{ subject.url }}')).toEqual({ ok: true, paths: [['subject', 'key'], ['subject', 'url']] });
		const subject = { key: 'acme/app#7', url: 'https://example.test/acme/app/issues/7' };
		expect(renderTemplate('{{ subject.key }} {{ subject.url }}', { inputs: {}, trigger: {}, nodes: {}, subject })).toEqual({ ok: true, value: 'acme/app#7 https://example.test/acme/app/issues/7', emptyParts: 0 });
		expect(renderTemplate('{{ subject.key }}', { inputs: {}, trigger: {}, nodes: {} })).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
	});
});
