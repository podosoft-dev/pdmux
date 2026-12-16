import { describe, expect, it } from 'vitest';
import { CHECK_LIMITS, checkRuleProblems, checkSentence, parseWorkflow, ruleReadsInput, sessionCheckBranch, WORKFLOW_SCHEMA } from '../src/index.js';

const problems = (rule: Record<string, unknown>): string[] => checkRuleProblems({ id: 'r', kind: 'ran', tool: 'Skill', ...rule }).map((problem) => `${problem.code} ${problem.field}`);
const condition = (field: string, pattern = 'x'): { field: string; pattern: string } => ({ field, pattern });

describe('conditions on a tool call\'s input', () => {
	it('[TC-PDAUTO-126] one to four conditions, each field once, on a tool other than the shell', () => {
		expect(problems({ input: [condition('skill', '^code-review$'), condition('args', '^(medium|high)\\b')] })).toEqual([]);
		expect(problems({ kind: 'didNot', tool: 'WebFetch', input: [condition('url')] })).toEqual([]);
		expect(problems({ tool: 'mcp__server__tool', input: ['a', 'b-c', '_d', 'e9'].map((field) => condition(field)) })).toEqual([]);

		expect(problems({ tool: 'Bash', input: [condition('command')] })).toEqual(['FIELD_INVALID input']);
		expect(checkRuleProblems({ id: 'r', kind: 'ran', tool: 'Bash', input: [condition('command')] })[0]?.message).toContain('use command');
		expect(problems({ input: [condition('skill'), condition('args'), condition('skill')] })).toEqual(['FIELD_INVALID input[2].field']);
		expect(problems({ input: Array.from({ length: CHECK_LIMITS.inputs + 1 }, (_, index) => condition(`f${index}`)) })).toEqual(['FIELD_INVALID input']);
		expect(problems({ input: [] })).toEqual(['FIELD_INVALID input']);
		expect(problems({ input: { skill: 'x' } })).toEqual(['FIELD_INVALID input']);
	});

	it('[TC-PDAUTO-126] a condition is a field at the top of the input and a pattern, and nothing else', () => {
		expect(problems({ input: [{ field: 'skill' }, { pattern: 'x' }, 'skill'] })).toEqual(['FIELD_REQUIRED input[0].pattern', 'FIELD_REQUIRED input[1].field', 'FIELD_INVALID input[2]']);
		for (const field of ['options.deep', '9a', '-a', '', 'a b', 'a'.repeat(65), 5]) {
			expect(problems({ input: [{ field, pattern: 'x' }] }), String(field)).toEqual(['FIELD_INVALID input[0].field']);
		}
		expect(problems({ input: [{ field: 'a', pattern: 5 }] })).toEqual(['FIELD_INVALID input[0].pattern']);
		expect(problems({ input: [{ field: 'a', pattern: 'x', flags: 'i' }] })).toEqual(['UNKNOWN_FIELD input[0].flags']);
	});

	it('[TC-PDAUTO-125] a pattern the host cannot run is refused at its condition', () => {
		for (const pattern of ['(?=x)', '(a)\\1', '(?>a)', '(', 'x'.repeat(CHECK_LIMITS.pattern + 1), '((a{100}){100})']) {
			expect(problems({ input: [condition('skill'), condition('args', pattern)] }), pattern.slice(0, 20)).toEqual(['CHECK_PATTERN_INVALID input[1].pattern']);
		}
	});

	it('[TC-PDAUTO-126] a git rule has no input, and the definition names the problem at its place', () => {
		const at = { x: 0, y: 0 };
		const flow = (rules: unknown[]): unknown => ({
			schema: WORKFLOW_SCHEMA,
			name: 'Check',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'pick', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: at },
				{ id: 'ask', type: 'agent.prompt', config: { text: 'Review' }, position: at },
				{ id: 'check', type: 'session.check', config: { since: 'ask', rules }, position: at },
				{ id: 'done', type: 'lease.release', config: {}, position: at },
			],
			edges: [['start', 'pick', 'success'], ['pick', 'ask', 'success'], ['ask', 'check', 'success'], ['check', 'done', 'pass']].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
		});
		const issues = (rules: unknown[]): string[] => {
			const parsed = parseWorkflow(flow(rules));
			return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path}`);
		};
		expect(issues([{ id: 'r', kind: 'ran', tool: 'Skill', input: [condition('skill')], afterLastChange: true }])).toEqual([]);
		expect(issues([{ id: 'r', kind: 'git', test: 'clean', input: [condition('skill')] }])).toEqual(['UNKNOWN_FIELD nodes[3].config.rules[0].input']);
		expect(issues([{ id: 'r', kind: 'ran', tool: 'Skill', input: [condition('skill', '(')] }])).toEqual(['CHECK_PATTERN_INVALID nodes[3].config.rules[0].input[0].pattern']);
	});

	it('[TC-PDAGENT-395] "cannot tell" takes no-record and is never a pass, and a rule that failed outright still wins', () => {
		const rules = [{ id: 'review' }, { id: 'push' }];
		const unsure = { id: 'review', passed: false, reason: 'input-not-recorded', count: 1 };
		expect(sessionCheckBranch(rules, [unsure, { id: 'push', passed: true, reason: 'not-called' }])).toBe('no-record');
		expect(sessionCheckBranch(rules, [unsure, { id: 'push', passed: false, reason: 'called' }])).toBe('fail');
		const rule = { id: 'review', kind: 'ran' as const, tool: 'Skill', input: [condition('args', 'secret-looking')] };
		const sentence = checkSentence(rule, unsure);
		expect(sentence).toEqual({ key: 'input-not-recorded', values: { id: 'review', count: 1, reason: 'input-not-recorded', tool: 'Skill' } });
	});

	it('[TC-PDAUTO-123] only a rule with conditions needs an agent that reads them', () => {
		expect(ruleReadsInput({ input: [condition('skill')] })).toBe(true);
		expect(ruleReadsInput({})).toBe(false);
		expect(ruleReadsInput({ input: [] })).toBe(false);
	});
});
