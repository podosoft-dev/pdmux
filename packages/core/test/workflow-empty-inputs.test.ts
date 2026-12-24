import { describe, expect, it } from 'vitest';
import { emptyInputRule, renderNodeFields, renderTemplate, renderTemplatePartial, resolveInputs, withInputDefaults, WORKFLOW_NODE_TYPES, type TemplateContext, type WorkflowInput } from '../src/index.js';

const input = (extra: Partial<WorkflowInput> = {}): WorkflowInput => ({ key: 'x', label: 'X', type: 'string', ...extra });
const context = (inputs: Record<string, unknown>): TemplateContext => ({ inputs, trigger: {}, nodes: { past: { output: { stdout: '' } } } });

describe('[TC-PDFLOW-751] every setting that holds a template says what an empty input does to it', () => {
	// ⚠ THE WHOLE LIST, NOT A SAMPLE. A setting that becomes a command's argument, a folder, a path or an address is `part` or
	// `any`; the rest is text somebody reads, or a setting where a missing value has always read as empty. A new template
	// setting is missing here until somebody decides which it is.
	const ANY = ['agent.judge.ai', 'agent.judge.cwd', 'agent.run.ai', 'agent.run.cwd', 'agent.start.cwd', 'claim.check.repo', 'claim.release.repo', 'claim.set.repo', 'host.exec.cwd', 'host.exec.outcomes', 'http.request.path', 'issue.get.issue', 'issue.get.save', 'issue.move.issue', 'issue.move.to', 'issue.update.addLabels', 'issue.update.issue', 'issue.update.removeLabels', 'issue.update.status', 'session.pick.ai'];
	const PART = ['host.exec.args'];
	const ALLOW = [
		'agent.answer.text', 'agent.judge.prompt', 'agent.prompt.text', 'agent.run.prompt', 'agent.task.nudge', 'agent.task.questions', 'agent.task.text', 'agent.wait.questions',
		'approval.facts', 'approval.localized', 'approval.message', 'approval.title',
		// A claim's other settings are left out when they come to nothing, as they are for an input that has no value.
		'claim.check.paths', 'claim.set.branch', 'claim.set.issue', 'claim.set.paths',
		'condition.left', 'condition.right', 'handoff.localized', 'handoff.message',
		'http.request.body', 'issue.move.comment', 'issue.update.comment', 'notify.key', 'notify.message', 'notify.title', 'session.pick.prefer', 'session.tag.tags',
	];
	const HOLDS = new Set(['template', 'templates', 'json', 'localized', 'save', 'execOutcomes', 'questions', 'facts']);

	it('[TC-PDFLOW-751] lists them all', () => {
		const found: Record<string, string[]> = { any: [], part: [], allow: [] };
		for (const [type, spec] of Object.entries(WORKFLOW_NODE_TYPES)) {
			for (const [name, field] of Object.entries(spec.fields)) {
				if (HOLDS.has(field.kind)) found[emptyInputRule(type, name, 'text {{ inputs.x }}')]?.push(`${type}.${name}`);
			}
		}
		expect({ any: found.any?.sort(), part: found.part?.sort(), allow: found.allow?.sort() }).toEqual({ any: ANY, part: PART, allow: ALLOW });
	});

	it('[TC-PDFLOW-751] refuses a part left empty wherever the text puts it, and only for a run input', () => {
		for (const text of ['work/{{ inputs.x }}', '{{ inputs.x }}/work', ' {{ inputs.x }}', '{{ inputs.x }}{{ inputs.y }}', '{{ inputs.y }}{{ inputs.x }}', '--key={{inputs.x}}', '🗂{{ inputs.x }}']) {
			expect(renderTemplate(text, context({ x: '', y: 'full' }), { empty: 'part' }), text).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING', path: 'inputs.x' });
			expect(renderTemplatePartial(text, context({ x: '', y: 'full' }), { empty: 'part' }), text).toMatchObject({ missing: [], empty: ['inputs.x'] });
		}
		// The whole text is the one template: an empty argument is an argument, an empty place is no place.
		expect(renderTemplate('{{ inputs.x }}', context({ x: '' }), { empty: 'part' })).toEqual({ ok: true, value: '', emptyParts: 1 });
		expect(renderTemplate('{{ inputs.x }}', context({ x: '' }), { empty: 'any' })).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING' });
		// Filled in, or not a run input: as it always was.
		expect(renderTemplate('work/{{ inputs.x }}', context({ x: 'a' }), { empty: 'any' })).toMatchObject({ ok: true, value: 'work/a' });
		expect(renderTemplate('work/{{ nodes.past.output.stdout }}', context({}), { empty: 'any' })).toMatchObject({ ok: true, value: 'work/' });
	});

	it('[TC-PDFLOW-751] an empty input cannot shorten the destination of a move to another stage', () => {
		for (const to of ['{{ inputs.x }}', 'ready{{ inputs.x }}']) {
			const result = renderNodeFields({ type: 'issue.move', config: { to } }, context({ x: '' }), { first: true });
			expect(result.problems).toMatchObject([{ field: 'to', code: 'TEMPLATE_MISSING' }]);
		}
	});

	it('[TC-PDFLOW-751] a line typed into a coding CLI that starts with ! is a command, and one that does not is text', () => {
		const prompt = (text: string): ReturnType<typeof renderNodeFields> => renderNodeFields({ type: 'agent.prompt', config: { text } }, context({ x: '' }), { first: true });
		for (const line of ['! rm -rf work/{{ inputs.x }}', '{{ inputs.x }}! rm -rf work']) expect(prompt(line).problems, line).toMatchObject([{ field: 'text', code: 'TEMPLATE_MISSING' }]);
		expect(prompt('Look at {{ inputs.x }}!')).toMatchObject({ problems: [], fields: [{ value: 'Look at !' }] });
	});
});

describe('[TC-PDFLOW-748] what a run holds for an input', () => {
	const one = (declared: WorkflowInput, given: Record<string, unknown>): unknown => {
		const result = resolveInputs([declared], given);
		return result.ok ? result.values : result.issues.map((issue) => issue.code);
	};

	it('[TC-PDFLOW-748] keeps "" for an optional text that has a default, given or not', () => {
		for (const type of ['string', 'text'] as const) {
			expect(one(input({ type, default: '' }), {})).toEqual({ x: '' });
			expect(one(input({ type, default: 'develop' }), { x: '' })).toEqual({ x: '' });
			expect(one(input({ type, default: 'develop' }), {})).toEqual({ x: 'develop' });
		}
	});

	it('[TC-PDFLOW-747] leaves out an optional text with no default, given as "" or not at all', () => {
		expect(one(input(), {})).toEqual({});
		expect(one(input(), { x: '' })).toEqual({});
	});

	it('[TC-PDFLOW-749] refuses "" for a required input, whatever its default', () => {
		for (const declared of [input({ required: true }), input({ required: true, default: 'a' }), input({ required: true, default: '' })]) expect(one(declared, { x: '' })).toEqual(['FIELD_REQUIRED']);
		expect(one(input({ required: true, default: '' }), {})).toEqual(['FIELD_REQUIRED']);
	});

	it('[TC-PDFLOW-750] takes the default of a number, a yes/no or a choice given as ""', () => {
		expect(one(input({ type: 'number', default: 3 }), { x: '' })).toEqual({ x: 3 });
		expect(one(input({ type: 'boolean', default: true }), { x: '' })).toEqual({ x: true });
		expect(one(input({ type: 'select', options: ['a', 'b'], default: 'b' }), { x: '' })).toEqual({ x: 'b' });
		expect(one(input({ type: 'number' }), { x: '' })).toEqual({});
	});

	it('[TC-PDFLOW-757] fills in what an ended run lacks and changes nothing it has', () => {
		const declared = [input({ default: '' }), input({ key: 'base', default: 'main' }), input({ key: 'n', type: 'number', default: 2 }), input({ key: 'none' }), input({ key: 'must', required: true, default: '' })];
		expect(withInputDefaults(declared, { base: 'release', gone: 'kept' })).toEqual({ x: '', base: 'release', n: 2, gone: 'kept' });
	});
});
