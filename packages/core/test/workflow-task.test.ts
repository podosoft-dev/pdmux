import { describe, expect, it } from 'vitest';
import {
	continueNeedsConfirm,
	cutText,
	edgeConditions,
	parseWorkflow,
	renderTemplate,
	TASK_LINE_MAX,
	TASK_RESULT_FOLDER,
	TASK_TEXT_MAX,
	taskPatternIssue,
	taskReading,
	taskResultPath,
	WORKFLOW_SCHEMA,
	type WorkflowIssue,
} from '../src/index.js';

/** What a server's evaluator does, here a plain regular expression: this is test code, not core. */
const regexAsk = (pattern: string, flags: string, subject: string): boolean => new RegExp(pattern, flags).test(subject);

const at = { x: 0, y: 0 };

const PROMPT = 'Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of {{ task.resultPath }}.';

function flow(task: Record<string, unknown>, extra: Record<string, unknown>[] = []): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Task',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'idle' }, position: at },
			{ id: 'task', type: 'agent.task', config: task, position: at },
			...extra,
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'task', when: 'success' },
			...extra.map((node, index) => ({ id: `x${index}`, from: 'task', to: node.id, when: 'success' })),
		],
	};
}

const lineTask = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
	text: PROMPT,
	result: 'line',
	outcomes: [
		{ name: 'done', pattern: '^DONE\\b' },
		{ name: 'blocked', pattern: '^BLOCKED\\b' },
		{ name: 'review', pattern: '^REVIEW\\b' },
	],
	...more,
});

function issuesOf(raw: Record<string, unknown>): WorkflowIssue[] {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues;
}

const codes = (raw: Record<string, unknown>): string[] => issuesOf(raw).map((issue) => `${issue.code} ${issue.path}`);

describe('[TC-PDFLOW-181] agent.task is checked when it is saved', () => {
	it('takes a task with a result, and its branches are its outcomes, no-result and those of a wait', () => {
		const parsed = parseWorkflow(flow(lineTask({ nudges: 2, nudge: 'Write it to {{ task.resultPath }}', keepText: true, maxBytes: 8_192, folder: '.cache/my-results' })));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const task = parsed.definition.nodes.find((node) => node.id === 'task');
		expect(task && edgeConditions(task, parsed.definition)).toEqual(['success', 'failure', 'done', 'blocked', 'review', 'no-result', 'waiting', 'interrupted', 'intervened']);
	});

	it('takes a task without a result: a prompt and its turn, with the branches of a wait', () => {
		const parsed = parseWorkflow(flow({ text: 'Tidy the README' }));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const task = parsed.definition.nodes.find((node) => node.id === 'task');
		expect(task && edgeConditions(task, parsed.definition)).toEqual(['success', 'failure', 'idle', 'waiting', 'interrupted', 'intervened']);
	});

	it('refuses result settings on a task that reads no result', () => {
		expect(codes(flow({ text: 'x', outcomes: [{ name: 'done', pattern: 'x' }], nudges: 1 }))).toEqual([
			'TASK_RESULT_UNSET nodes[2].config.outcomes',
			'TASK_RESULT_UNSET nodes[2].config.nudges',
		]);
	});

	it('wants outcomes, a field for JSON and no field for a line', () => {
		expect(codes(flow({ text: PROMPT, result: 'line' }))).toEqual(['FIELD_REQUIRED nodes[2].config.outcomes']);
		expect(codes(flow(lineTask({ result: 'json' })))).toEqual(['FIELD_REQUIRED nodes[2].config.field']);
		expect(codes(flow(lineTask({ field: 'status' })))).toEqual(['TASK_RESULT_UNSET nodes[2].config.field']);
		expect(codes(flow(lineTask({ result: 'json', field: 'result.status' })))).toEqual([]);
		expect(codes(flow(lineTask({ result: 'json', field: 'a..b' })))).toEqual(['FIELD_INVALID nodes[2].config.field']);
	});

	it('refuses outcome names that are not names, are built in, repeat, or are more than eight', () => {
		const named = (...names: string[]): Record<string, unknown> => flow(lineTask({ outcomes: names.map((name) => ({ name, pattern: 'x' })) }));
		expect(codes(named('Done'))).toEqual(['TASK_OUTCOME_NAME nodes[2].config.outcomes[0].name']);
		expect(codes(named('a'.repeat(33)))).toEqual(['TASK_OUTCOME_NAME nodes[2].config.outcomes[0].name']);
		for (const builtIn of ['no-result', 'success', 'failure', 'idle', 'waiting', 'interrupted', 'intervened']) {
			expect(codes(named(builtIn)), builtIn).toEqual(['TASK_OUTCOME_NAME nodes[2].config.outcomes[0].name']);
		}
		expect(codes(named('done', 'done'))).toEqual(['DUPLICATE_ID nodes[2].config.outcomes[1].name']);
		expect(codes(named('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'))).toEqual([]);
		expect(codes(named('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'))).toEqual(['FIELD_INVALID nodes[2].config.outcomes']);
		expect(codes(flow(lineTask({ outcomes: [{ name: 'done', pattern: 'x', extra: 1 }] })))).toEqual(['UNKNOWN_FIELD nodes[2].config.outcomes[0].extra']);
	});

	it('keeps the nudges, the size cap and the folder in bounds, and the folder out of the agent\'s own', () => {
		expect(codes(flow(lineTask({ nudges: 6 })))).toEqual(['FIELD_INVALID nodes[2].config.nudges']);
		expect(codes(flow(lineTask({ nudges: 0 })))).toEqual([]);
		expect(codes(flow(lineTask({ maxBytes: 65_537 })))).toEqual(['FIELD_INVALID nodes[2].config.maxBytes']);
		expect(codes(flow(lineTask({ maxBytes: 65_536 })))).toEqual([]);
		for (const folder of ['/tmp/x', '~/x', '../x', 'a/../b', '.', 'a/./b']) {
			expect(codes(flow(lineTask({ folder }))), folder).toEqual(['FIELD_INVALID nodes[2].config.folder']);
		}
		for (const folder of ['.cache/pdmux', '.cache/pdmux/tasks', '.local/state/pdmux', '.local', '.cache']) {
			expect(codes(flow(lineTask({ folder }))), folder).toEqual(['TASK_FOLDER_INVALID nodes[2].config.folder']);
		}
		expect(codes(flow(lineTask({ folder: '.cache/pdmux-tasks' })))).toEqual([]);
	});

	it('wants the prompt to name where the result goes', () => {
		expect(codes(flow(lineTask({ text: 'Fix the bug' })))).toEqual(['TASK_PATH_UNNAMED nodes[2].config.text']);
	});

	it('asks before continuing from it, as from any step that types into a session', () => {
		expect(continueNeedsConfirm('agent.task')).toBe(true);
	});
});

describe('[TC-PDFLOW-182] an outcome pattern cannot burn time', () => {
	it('takes plain patterns', () => {
		for (const pattern of ['^DONE\\b', '^(DONE|BLOCKED)$', '^status:\\s*(\\w+)\\s*$', '[A-Z]+', '^(?:ok)?$', 'a{2}', '(abc)+', '^\\d{1,3}$']) {
			expect(taskPatternIssue(pattern), pattern).toBeNull();
		}
	});

	it('refuses a repeated group that repeats or chooses inside it', () => {
		for (const pattern of ['(a+)+$', '(a*)*', '(a|aa)+', '(?:x|y)*z', '((ab)+)+', '((a|b))+', '(a+){2,}', '(\\d+)*']) {
			expect(taskPatternIssue(pattern), pattern).toMatch(/repeated group/);
		}
	});

	it('refuses back-references, more than three repeats, too long a pattern and what does not compile', () => {
		expect(taskPatternIssue('(a)\\1')).toMatch(/refer back/);
		expect(taskPatternIssue('(?<x>a)\\k<x>')).toMatch(/refer back/);
		expect(taskPatternIssue('a*b*c*d*')).toMatch(/at most 3/);
		expect(taskPatternIssue('a*b*c*')).toBeNull();
		expect(taskPatternIssue('x'.repeat(201))).toMatch(/1 to 200/);
		expect(taskPatternIssue('')).toMatch(/1 to 200/);
		expect(taskPatternIssue('(')).toMatch(/not a regular expression/);
		// A quantifier inside a class is a character, not a repeat.
		expect(taskPatternIssue('[*+]+[a-z]+')).toBeNull();
	});

	it('shows the refusal on the outcome at save', () => {
		expect(codes(flow(lineTask({ outcomes: [{ name: 'done', pattern: '(a+)+' }] })))).toEqual(['TASK_PATTERN_INVALID nodes[2].config.outcomes[0].pattern']);
	});
});

describe('[TC-PDFLOW-183] only the task names its result file', () => {
	it('lets its prompt and reminder name task.resultPath, and fills it in', () => {
		expect(codes(flow(lineTask({ nudge: 'Now write {{ task.resultPath }}' })))).toEqual([]);
		expect(renderTemplate('Write {{ task.resultPath }}', { inputs: {}, trigger: {}, nodes: {}, task: { resultPath: 'a/b.txt' } })).toEqual({ ok: true, value: 'Write a/b.txt', emptyParts: 0 });
	});

	it('refuses it anywhere else, and in a task that reads no result', () => {
		expect(codes(flow(lineTask(), [{ id: 'tell', type: 'notify', config: { title: '{{ task.resultPath }}' }, position: at }]))).toEqual(['TEMPLATE_TASK_OUTSIDE nodes[3].config.title']);
		expect(codes(flow({ text: 'Write {{ task.resultPath }}' }))).toEqual(['TEMPLATE_TASK_OUTSIDE nodes[2].config.text']);
		expect(parseWorkflow(flow(lineTask({ text: 'Write {{ task.other }}' }))).ok).toBe(false);
	});
});

describe('[TC-PDFLOW-184] a result file becomes an outcome', () => {
	const config = lineTask();

	it('takes the first outcome that matches the first line', () => {
		const both = lineTask({ outcomes: [{ name: 'first', pattern: 'DONE' }, { name: 'second', pattern: '^DONE' }] });
		expect(taskReading(both, ['DONE now', 'BLOCKED'], false, regexAsk)).toEqual({ kind: 'outcome', outcome: 'first', value: 'DONE now' });
		expect(taskReading(config, ['REVIEW: tests', 'DONE'], false, regexAsk)).toMatchObject({ kind: 'outcome', outcome: 'review' });
		expect(taskReading(config, ['\ufeffBLOCKED'], false, regexAsk)).toMatchObject({ kind: 'outcome', outcome: 'blocked', value: 'BLOCKED' });
	});

	it('says no-match, with what it read, when no pattern matches', () => {
		expect(taskReading(config, ['maybe', 'DONE'], false, regexAsk)).toEqual({ kind: 'none', reason: 'no-match', value: 'maybe' });
	});

	it('runs patterns on at most 200 characters of the line', () => {
		const late = lineTask({ outcomes: [{ name: 'late', pattern: 'X$' }] });
		expect(taskReading(late, [`${'a'.repeat(TASK_LINE_MAX - 1)}X`], false, regexAsk)).toMatchObject({ kind: 'outcome', outcome: 'late' });
		expect(taskReading(late, [`${'a'.repeat(TASK_LINE_MAX)}X`], false, regexAsk)).toMatchObject({ kind: 'none', reason: 'no-match' });
	});

	it('reads one field of a JSON result', () => {
		const json = lineTask({ result: 'json', field: 'result.state', outcomes: [{ name: 'done', pattern: '^done$' }, { name: 'number', pattern: '^7$' }] });
		expect(taskReading(json, ['{"result":', '{"state":"done"}}'], false, regexAsk)).toEqual({ kind: 'outcome', outcome: 'done', value: 'done' });
		expect(taskReading(json, ['{"result":{"state":7}}'], false, regexAsk)).toMatchObject({ kind: 'outcome', outcome: 'number' });
		expect(taskReading(json, ['{"result":{"state":{"deep":1}}}'], false, regexAsk)).toEqual({ kind: 'none', reason: 'no-field' });
		expect(taskReading(json, ['{"result":{}}'], false, regexAsk)).toEqual({ kind: 'none', reason: 'no-field' });
		expect(taskReading(json, ['DONE'], false, regexAsk)).toEqual({ kind: 'none', reason: 'not-json' });
		// A line the reader cut is not JSON, whatever is left of it.
		expect(taskReading(json, ['{"result":{"state":"done"}}'], true, regexAsk)).toEqual({ kind: 'none', reason: 'not-json' });
	});

	it('keeps the text only when asked, cut to 4,000 characters', () => {
		expect(taskReading(config, ['DONE'], false, regexAsk)).not.toHaveProperty('text');
		const kept = taskReading(lineTask({ keepText: true }), ['DONE', 'x'.repeat(5_000)], false, regexAsk);
		expect(kept).toMatchObject({ kind: 'outcome', outcome: 'done' });
		expect(kept.text?.length).toBe(TASK_TEXT_MAX);
	});
});

describe('[TC-PDFLOW-185] what a task stores is well formed, and its file is its own', () => {
	it('cuts on code points, never inside a character, and drops what Postgres refuses', () => {
		const emoji = '😀'.repeat(5);
		expect(cutText(emoji, 3)).toBe('😀😀😀');
		expect(cutText(`a\u0000b`, 10)).toBe('ab');
		expect(cutText(`a\ud800b`, 10)).toBe('a\ufffdb');
		expect(cutText(`\udc00`, 10)).toBe('\ufffd');
		const value = taskReading(lineTask({ keepText: true }), [`${'😀'.repeat(TASK_LINE_MAX + 5)}`], false, regexAsk);
		expect(Array.from(value.kind === 'none' ? (value.value ?? '') : '').length).toBe(TASK_LINE_MAX);
		// Well formed: encodeURIComponent throws on a lone surrogate.
		expect(() => encodeURIComponent(value.text ?? '')).not.toThrow();
	});

	it('names a new file for every run, node, pass and attempt, in the folder the author chose', () => {
		const base = { runId: 'r1', nodeId: 'task', pass: 0, attempt: 0 };
		const paths = new Set([
			taskResultPath(lineTask(), base),
			taskResultPath(lineTask(), { ...base, runId: 'r2' }),
			taskResultPath(lineTask(), { ...base, nodeId: 'other' }),
			taskResultPath(lineTask(), { ...base, pass: 1 }),
			taskResultPath(lineTask(), { ...base, attempt: 1 }),
		]);
		expect(paths.size).toBe(5);
		expect(taskResultPath(lineTask(), base)).toBe(`${TASK_RESULT_FOLDER}/r1/task-p0-a0.txt`);
		expect(taskResultPath(lineTask({ result: 'json', folder: 'work/out/' }), base)).toBe('work/out/r1/task-p0-a0.json');
	});
});
