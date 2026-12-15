import { describe, expect, it } from 'vitest';
import { renderJsonTemplate, renderTemplate, templatePaths, type TemplateContext } from '../src/index.js';

const context: TemplateContext = {
	inputs: { issue: 'Empty titles', count: 3, draft: false },
	trigger: { body: { issue: { number: 42, labels: ['bug', 'ui'] }, note: null } },
	nodes: { tests: { output: { exitCode: 1, stdout: 'FAILED (failures=1)' } } },
};

describe('workflow templates', () => {
	it('[TC-PDFLOW-002] substitutes inputs, the trigger body and node outputs by path', () => {
		expect(renderTemplate('Fix #{{ trigger.body.issue.number }}: {{inputs.issue}}', context)).toEqual({ ok: true, value: 'Fix #42: Empty titles', emptyParts: 0 });
		expect(renderTemplate('{{ nodes.tests.output.exitCode }} / {{ inputs.draft }} / {{ trigger.body.issue.labels.1 }}', context)).toEqual({ ok: true, value: '1 / false / ui', emptyParts: 0 });
		// A whole object comes out as JSON, null as nothing.
		expect(renderTemplate('{{ trigger.body.issue.labels }}|{{ trigger.body.note }}', context)).toEqual({ ok: true, value: '["bug","ui"]|', emptyParts: 1 });
	});

	it('[TC-PDFLOW-002] a missing path is an error unless absence is asked for', () => {
		expect(renderTemplate('{{ trigger.body.issue.title }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING', path: 'trigger.body.issue.title' });
		expect(renderTemplate('{{ trigger.body.issue.labels.5 }}', context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		expect(renderTemplate('[{{ trigger.body.issue.title }}]', context, { missing: 'empty' })).toEqual({ ok: true, value: '[]', emptyParts: 1 });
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

describe('empty parts', () => {
	it('[TC-PDFLOW-532] counts the filled-in parts that came out empty or blank, emoji and all, and never the text around them', () => {
		const parts = (text: string, inputs: Record<string, unknown>, missing?: 'empty'): unknown => {
			const rendered = renderTemplate(text, { inputs, trigger: {}, nodes: {} }, missing ? { missing } : {});
			return rendered.ok ? [rendered.value, rendered.emptyParts] : rendered.code;
		};
		expect(parts('~/work/{{ inputs.issue }}', { issue: '' })).toEqual(['~/work/', 1]);
		expect(parts('~/work/{{ inputs.issue }}', { issue: ' \t' })).toEqual(['~/work/ \t', 1]);
		expect(parts('~/work/{{ inputs.issue }}', { issue: null })).toEqual(['~/work/', 1]);
		expect(parts('~/work/{{ inputs.issue }}', {}, 'empty')).toEqual(['~/work/', 1]);
		expect(parts('~/{{ inputs.a }}/{{ inputs.b }}', { a: '', b: '' })).toEqual(['~//', 2]);
		expect(parts('~/work/{{ inputs.issue }}', { issue: '\u{1F600}' })).toEqual(['~/work/\u{1F600}', 0]);
		expect(parts('~/work/{{ inputs.issue }}', { issue: 0 })).toEqual(['~/work/0', 0]);
		expect(parts('  ', {})).toEqual(['  ', 0]);
	});
});

describe('templates in a request', () => {
	const context = { inputs: {}, trigger: { event: { session: { name: 'a"b/../c?d', count: 3 } } }, nodes: {} };

	it('[TC-PDFLOW-030] a path encodes what a template fills in, and only that', () => {
		const rendered = renderTemplate('/issues/{{ trigger.event.session.name }}?n={{ trigger.event.session.count }}', context, { encode: encodeURIComponent });
		expect(rendered).toEqual({ ok: true, value: '/issues/a%22b%2F..%2Fc%3Fd?n=3', emptyParts: 0 });
	});

	it('[TC-PDFLOW-030] a body keeps its structure: a value never becomes a key, and a whole placeholder keeps its type', () => {
		const rendered = renderJsonTemplate({ title: 'Session {{ trigger.event.session.name }}', count: '{{ trigger.event.session.count }}', session: '{{ trigger.event.session }}', keep: [1, true, null] }, context);
		expect(rendered).toEqual({ ok: true, value: { title: 'Session a"b/../c?d', count: 3, session: { name: 'a"b/../c?d', count: 3 }, keep: [1, true, null] } });
		expect(renderJsonTemplate({ a: '{{ trigger.event.missing }}' }, context)).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
	});
});
