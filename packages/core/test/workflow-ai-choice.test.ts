import { describe, expect, it } from 'vitest';
import { aiNameFor, aiNamings, aiWarnings, parseWorkflow, traceWorkflow, type AiRecord, type WorkflowDefinition } from '../src/index.js';

type Json = Record<string, unknown>;
type Node = [id: string, type: string, config?: Json];
const HOST = '11111111-1111-4111-8111-000000000001';
const TEMPLATE = '{{ nodes.sort.output.choice }}';
const SORT: Node = ['sort', 'agent.judge', { hostId: HOST, prompt: 'How hard?', choices: [{ id: 'easy', description: 'Small' }, { id: 'hard', description: 'Large' }] }];
const READ: Node = ['read', 'issue.get', { connection: 'c', issue: 'AB-1' }];

/** The steps one after another; a judge goes on by each of its choices. */
const parse = (...nodes: Node[]): ReturnType<typeof parseWorkflow> => {
	const all: Node[] = [['t', 'trigger.manual'], ...nodes];
	const edges = all.slice(1).flatMap(([to], n) => {
		const [from, , config] = all[n]!;
		const branches = Array.isArray(config?.choices) ? (config.choices as Array<{ id: string }>).map(({ id }) => id) : ['success'];
		return branches.map((when) => ({ id: `${from}-${when}`, from, to, when }));
	});
	return parseWorkflow({ schema: 'pdmux.workflow/v1', name: 'Flow', inputs: [], nodes: all.map(([id, type, config = {}]) => ({ id, type, position: { x: 0, y: 0 }, config })), edges });
};
/** What is wrong with the last of the steps: `field CODE` for each. */
const refused = (...nodes: Node[]): string[] => {
	const parsed = parse(...nodes);
	return parsed.ok ? [] : parsed.issues.map(({ path, code }) => `${path.replace(/^nodes\[\d\]\.config\.?/, '')} ${code}`);
};
const pick = (config: Json, id = 'pick'): Node => [id, 'session.pick', { want: 'shell', ...config }];
const defined = (...nodes: Node[]): WorkflowDefinition => {
	const parsed = parse(...nodes);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
};

describe('[TC-PDAUTO-819] what may be saved', () => {
	it('[TC-PDAUTO-819] a template lists the names it may come to, and a plain name lists none', () => {
		expect(refused(SORT, pick({ ai: TEMPLATE, aiFrom: ['easy', 'hard'] }))).toEqual([]);
		expect(refused(SORT, pick({ ai: TEMPLATE }))).toEqual(['aiFrom AI_FROM_REQUIRED']);
		expect(refused(SORT, pick({ ai: TEMPLATE, aiFrom: [] }))).toEqual(['aiFrom AI_FROM_REQUIRED']);
		expect(refused(pick({ ai: 'easy', aiFrom: ['easy'] }))).toEqual(['aiFrom AI_FROM_UNUSED']);
		expect(refused(SORT, pick({ ai: TEMPLATE, aiFrom: ['Not a key'] }))).toEqual(['aiFrom[0] FIELD_INVALID']);
	});

	it('[TC-PDAUTO-819] nothing that decides between AIs stands without ai', () => {
		expect(refused(READ, pick({ aiFrom: ['a'], aiByLabel: [{ label: 'x', ai: 'a' }], labelsOf: 'read' }))).toEqual(['aiFrom AI_REQUIRED', 'aiByLabel AI_REQUIRED', 'labelsOf AI_REQUIRED']);
		expect(refused(pick({ program: 'claude' }, 'work'), pick({ program: 'codex', aiOtherThan: 'work', aiSameIfAlone: true }))).toEqual(['aiOtherThan AI_REQUIRED', 'aiSameIfAlone AI_REQUIRED']);
	});

	it('[TC-PDAUTO-819] labels go with the step that read the issue, each label once', () => {
		const aiByLabel = [{ label: 'Hard', ai: 'top' }];
		expect(refused(READ, pick({ ai: 'usual', aiByLabel, labelsOf: 'read' }))).toEqual([]);
		expect(refused(READ, pick({ ai: 'usual', aiByLabel }))).toEqual(['labelsOf AI_LABELS_OF_REQUIRED']);
		expect(refused(READ, pick({ ai: 'usual', labelsOf: 'read' }))).toEqual(['labelsOf AI_BY_LABEL_REQUIRED']);
		expect(refused(SORT, pick({ ai: 'usual', aiByLabel, labelsOf: 'sort' }))).toContain('labelsOf AI_LABELS_OF_INVALID');
		expect(refused(READ, pick({ ai: 'usual', aiByLabel: [...aiByLabel, { label: 'hard ', ai: 'low' }], labelsOf: 'read' }))).toEqual(['aiByLabel[1].label AI_LABEL_TWICE']);
		expect(refused(READ, pick({ ai: 'usual', aiByLabel: [{ label: ' ', ai: TEMPLATE, more: 1 }], labelsOf: 'read' }))).toHaveLength(3);
	});

	it('[TC-PDAUTO-819] the pick to differ from runs before and says which program it uses', () => {
		expect(refused(pick({ ai: 'top' }, 'work'), pick({ ai: 'review', aiOtherThan: 'work', aiSameIfAlone: true }))).toEqual([]);
		expect(refused(pick({ program: 'claude' }, 'work'), pick({ ai: 'review', aiOtherThan: 'work' }))).toEqual([]);
		expect(refused(pick({}, 'work'), pick({ ai: 'review', aiOtherThan: 'work' }))).toEqual(['aiOtherThan AI_OTHER_THAN_INVALID']);
		expect(refused(pick({ ai: 'review', aiOtherThan: 'pick' }))).toEqual(['aiOtherThan AI_OTHER_THAN_INVALID']);
		expect(refused(pick({ ai: 'review', aiSameIfAlone: true }))).toEqual(['aiSameIfAlone AI_OTHER_REQUIRED']);
	});

	it('[TC-PDAUTO-819] a judge and a run without a screen take an AI or settings of their own, not both', () => {
		const judge = (config: Json): Node => ['judge', 'agent.judge', { ...SORT[2], ...config }];
		const work = (config: Json): Node => ['work', 'agent.run', { hostId: HOST, prompt: 'Work', timeLimitMinutes: 5, ...config }];
		expect([refused(judge({ ai: 'top' })), refused(work({ ai: 'top' })), refused(SORT, work({ ai: TEMPLATE, aiFrom: ['easy', 'hard'] }))]).toEqual([[], [], []]);
		expect(refused(judge({ ai: 'top', model: 'opus', command: 'claude' }))).toEqual(['model AI_AND_SETTING', 'command AI_AND_SETTING']);
		expect(refused(work({ ai: 'top', model: 'opus', effort: 'high' }))).toEqual(['model AI_AND_SETTING', 'effort AI_AND_SETTING']);
		expect(refused(work({ aiFrom: ['top'] }))).toEqual(['aiFrom AI_REQUIRED']);
	});

	it('[TC-PDAUTO-819] a look comes after what decides which AI its pick asks for', () => {
		const look: Node = ['look', 'session.look', { pick: 'pick' }];
		const chosen = pick({ ai: TEMPLATE, aiFrom: ['easy', 'hard'] });
		expect(refused(SORT, look, chosen)).toEqual([]);
		expect(refused(look, SORT, chosen)).toEqual(['pick LOOK_AI_LATER']);
	});

	it('[TC-PDAUTO-819] a name nothing has here is told and not refused, as is one no AI of which can do the step', () => {
		const ai = (key: string, program: string): AiRecord => ({ id: key, key, label: key, kind: 'ai', enabled: true, revision: 1, spec: { program } });
		const definition = defined(READ, SORT, pick({ ai: TEMPLATE, aiFrom: ['easy', 'gone'], aiByLabel: [{ label: 'x', ai: 'lost' }], labelsOf: 'read' }), ['second', 'agent.judge', { ...SORT[2], ai: 'open' }], ['work', 'agent.run', { hostId: HOST, prompt: 'Work', timeLimitMinutes: 5, ai: 'easy' }]);
		expect(aiNamings(definition).map(({ nodeId, name }) => `${nodeId} ${name}`)).toEqual(['pick easy', 'pick gone', 'pick lost', 'second open', 'work easy']);
		expect(aiWarnings(definition, [ai('easy', 'codex'), ai('open', 'opencode')])).toEqual([
			{ nodeId: 'pick', name: 'gone', code: 'AI_UNKNOWN' }, { nodeId: 'pick', name: 'lost', code: 'AI_UNKNOWN' },
			{ nodeId: 'second', name: 'open', code: 'AI_STEP_UNSUPPORTED' }, { nodeId: 'work', name: 'easy', code: 'AI_STEP_UNSUPPORTED' },
		]);
	});
});

describe('[TC-PDAUTO-817] the AI by a label of the issue', () => {
	const config = { ai: 'usual', aiByLabel: [{ label: 'Hard', ai: 'top' }, { label: 'docs', ai: 'low' }] };
	const by = (labels: unknown): string => {
		const named = aiNameFor(config, 'usual', labels);
		return named.ok ? named.name : named.code;
	};
	it('[TC-PDAUTO-817] is the first in the order of the step, whatever the case and the order of the labels, else ai', () => {
		expect([by(['docs', 'HARD']), by(['Docs']), by(['harder']), by([]), by(undefined), by('hard')]).toEqual(['top', 'low', 'usual', 'usual', 'usual', 'usual']);
	});
});

describe('[TC-PDAUTO-818] a template that comes to a name', () => {
	const config = { ai: TEMPLATE, aiFrom: ['easy', 'hard'] };
	it('[TC-PDAUTO-818] is one of aiFrom or nothing, and what it came to is said cut short', () => {
		expect(aiNameFor(config, ' hard ')).toMatchObject({ ok: true, name: 'hard' });
		expect(aiNameFor(config, 'top')).toMatchObject({ ok: false, code: 'AI_NOT_ALLOWED', message: 'The step may use easy, hard, and its ai came to something else: top' });
		const long = aiNameFor(config, `${'x'.repeat(47)}🚀🚀`);
		expect(long.ok ? '' : long.message).toMatch(/x🚀$/u);
	});
});

describe('[TC-PDAUTO-823] what a trace says of the AI', () => {
	const seen = (definition: WorkflowDefinition, given: Array<{ nodeId: string; branch?: string; output?: Json }>): unknown => {
		const visit = traceWorkflow({ definition, given }).visits.find(({ nodeId }) => nodeId === 'pick');
		return [visit?.status, visit?.code, visit?.inputs.filter(({ field }) => field === 'ai' || field === 'aiByLabel').map(({ field, value, kind }) => `${field} ${value} ${kind}`)];
	};
	it('[TC-PDAUTO-823] it names the one the answers it was given come to, and fails as the run would on another', () => {
		const definition = defined(SORT, pick({ ai: TEMPLATE, aiFrom: ['easy'] }));
		expect(seen(definition, [{ nodeId: 'sort', branch: 'easy', output: { choice: 'easy' } }])).toEqual(['succeeded', null, ['ai easy rendered']]);
		expect(seen(definition, [{ nodeId: 'sort', branch: 'hard', output: { choice: 'hard' } }])).toEqual(['failed', 'AI_NOT_ALLOWED', ['ai hard rendered']]);
	});
	it('[TC-PDAUTO-823] it names the one by label, and says that it depends on them where it was given none', () => {
		const definition = defined(READ, pick({ ai: 'usual', aiByLabel: [{ label: 'hard', ai: 'top' }], labelsOf: 'read' }));
		expect(seen(definition, [{ nodeId: 'read', output: { labels: ['Hard'] } }])).toEqual(['succeeded', null, ['ai usual rendered', 'aiByLabel top rendered']]);
		expect(seen(definition, [])).toEqual(['succeeded', null, ['ai usual rendered', 'aiByLabel [by the labels read reads] placeholder']]);
	});
});
