import { describe, expect, it } from 'vitest';
import { renderTemplate, templatePaths, type TemplateContext } from '../src/index.js';

const context: TemplateContext = {
	inputs: { issue: 'Empty titles', count: 3, draft: false },
	trigger: { body: { issue: { number: 42, labels: ['bug', 'ui'] }, note: null } },
	nodes: { tests: { output: { exitCode: 1, stdout: 'FAILED (failures=1)' } } },
};

describe('workflow templates', () => {
	it('[TC-PDFLOW-002] substitutes inputs, the trigger body and node outputs by path', () => {
		expect(renderTemplate('Fix #{{ trigger.body.issue.number }}: {{inputs.issue}}', context)).toEqual({ ok: true, value: 'Fix #42: Empty titles' });
		expect(renderTemplate('{{ nodes.tests.output.exitCode }} / {{ inputs.draft }} / {{ trigger.body.issue.labels.1 }}', context)).toEqual({ ok: true, value: '1 / false / ui' });
		// A whole object comes out as JSON, null as nothing.
		expect(renderTemplate('{{ trigger.body.issue.labels }}|{{ trigger.body.note }}', context)).toEqual({ ok: true, value: '["bug","ui"]|' });
	});

	it('[TC-PDFLOW-002] a missing path is an error unless absence is asked for', () => {
		expect(renderTemplate('{{ trigger.body.issue.title }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING', path: 'trigger.body.issue.title' });
		expect(renderTemplate('{{ trigger.body.issue.labels.5 }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		expect(renderTemplate('[{{ trigger.body.issue.title }}]', context, { missing: 'empty' })).toEqual({ ok: true, value: '[]' });
	});

	it('[TC-PDFLOW-002] nothing but a dotted path is accepted, so nothing is ever evaluated', () => {
		for (const text of ['{{ inputs.count + 1 }}', '{{ process.env.HOME }}', '{{ inputs }}', '{{ nodes.tests.exitCode }}', '{{ inputs.issue', "{{ inputs['issue'] }}", '{{ constructor.name }}']) {
			expect(renderTemplate(text, context)).toMatchObject({ ok: false, code: 'TEMPLATE_SYNTAX' });
		}
		expect(templatePaths('a {{ inputs.x }} b {{ nodes.n.output.y }}')).toEqual({ ok: true, paths: [['inputs', 'x'], ['nodes', 'n', 'output', 'y']] });
	});

	it('[TC-PDFLOW-002] a path never walks into the prototype of the data it reads', () => {
		expect(renderTemplate('{{ trigger.body.constructor }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		expect(renderTemplate('{{ trigger.body.issue.labels.length }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		expect(renderTemplate('{{ inputs.issue.length }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
	});
});
