import { describe, expect, it } from 'vitest';
import {
	CHECK_LIMITS,
	CHECK_NO_RECORD_REASONS,
	checkRuleFields,
	checkRuleProblems,
	runVerdict,
	startNeedsNote,
	checkSentence,
	edgeConditions,
	parseWorkflow,
	patternProblem,
	sessionCheckBranch,
	WORKFLOW_SCHEMA,
	type WorkflowIssue,
} from '../src/index.js';

const at = { x: 0, y: 0 };

/** Prompt a CLI, wait, then check what it did: the shape the docs' worked example has. */
function checked(check: Record<string, unknown> = {}, extra: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] } = {}): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Check the work',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: at },
			{ id: 'ask', type: 'agent.prompt', config: { text: 'Fix the test' }, position: at },
			{ id: 'wait', type: 'agent.wait', config: {}, position: at },
			{
				id: 'check',
				type: 'session.check',
				config: {
					since: 'ask',
					rules: [
						{ id: 'tests', kind: 'ran', tool: 'Bash', command: '^bun run test\\b', afterLastChange: true },
						{ id: 'push', kind: 'didNot', tool: 'Bash', command: '\\bgit\\s+push\\b' },
						{ id: 'branch', kind: 'git', test: 'branch', pattern: '^fix/' },
						{ id: 'clean', kind: 'git', test: 'clean' },
					],
					...check,
				},
				position: at,
			},
			{ id: 'done', type: 'lease.release', config: {}, position: at },
			...(extra.nodes ?? []),
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'ask', when: 'success' },
			{ id: 'e3', from: 'ask', to: 'wait', when: 'success' },
			{ id: 'e4', from: 'wait', to: 'check', when: 'idle' },
			{ id: 'e5', from: 'check', to: 'done', when: 'pass' },
			...(extra.edges ?? []),
		],
	};
}

function issuesOf(value: unknown): WorkflowIssue[] {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues;
}

function codes(value: unknown): string[] {
	return issuesOf(value).map((issue) => `${issue.code} ${issue.path}`);
}

describe('session.check', () => {
	it('[TC-PDFLOW-201] a check of the session it prompted saves, and branches pass, fail and no-record', () => {
		expect(codes(checked())).toEqual([]);
		expect(edgeConditions({ type: 'session.check', config: {} })).toEqual(['success', 'failure', 'pass', 'fail', 'no-record']);
		// Only git rules: nothing to count from, so no prompt is needed.
		expect(codes(checked({ since: undefined, rules: [{ id: 'clean', kind: 'git', test: 'clean' }] }))).toEqual([]);
	});

	it('[TC-PDFLOW-202] since is required by a record rule and names a step that wrote into the same session before the check', () => {
		expect(codes(checked({ since: undefined }))).toEqual(['CHECK_SINCE_REQUIRED nodes[4].config.since']);
		// A wait sends nothing; the host has no mark for it.
		expect(codes(checked({ since: 'wait' }))).toEqual(['CHECK_SINCE_INVALID nodes[4].config.since']);
		// After the check is too late.
		const later = checked({ since: 'later' }, {
			nodes: [{ id: 'later', type: 'agent.prompt', config: { text: 'Then this' }, position: at }],
			edges: [{ id: 'e6', from: 'check', to: 'later', when: 'fail' }],
		});
		expect(codes(later)).toEqual(['CHECK_SINCE_INVALID nodes[4].config.since']);
		// A prompt to another session the run holds.
		const other = checked({ since: 'ask2', session: 'pick' }, {
			nodes: [
				{ id: 'pick2', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: at },
				{ id: 'ask2', type: 'agent.prompt', config: { text: 'Elsewhere', session: 'pick2' }, position: at },
			],
			edges: [
				{ id: 'e6', from: 'start', to: 'pick2', when: 'success' },
				{ id: 'e7', from: 'pick2', to: 'ask2', when: 'success' },
				{ id: 'e8', from: 'ask2', to: 'check', when: 'success' },
			],
		});
		const definition = other as { nodes: Record<string, unknown>[] };
		for (const node of definition.nodes) if (node.id === 'ask' || node.id === 'wait' || node.id === 'done') (node.config as Record<string, unknown>).session = 'pick';
		expect(codes(other)).toEqual(['CHECK_SINCE_INVALID nodes[4].config.since']);
	});

	it('[TC-PDAUTO-078] since may name an agent.task before the check, as it names a prompt', () => {
		const task = {
			schema: WORKFLOW_SCHEMA,
			name: 'Task, then check',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'pick', type: 'session.pick', config: { want: 'idle', program: 'claude' }, position: at },
				{ id: 'task', type: 'agent.task', config: { text: 'Fix it. Write DONE on the first line of {{ task.resultPath }}', result: 'line', outcomes: [{ name: 'done', pattern: '^DONE' }] }, position: at },
				{ id: 'check', type: 'session.check', config: { since: 'task', rules: [{ id: 'tests', kind: 'ran', tool: 'Bash', command: '^bun run test' }] }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
				{ id: 'e2', from: 'pick', to: 'task', when: 'success' },
				{ id: 'e3', from: 'task', to: 'check', when: 'done' },
			],
		};
		expect(codes(task)).toEqual([]);
	});

	it('[TC-PDFLOW-203] rules are 1 to 16 with unique ids, each kind with its own fields and nothing else', () => {
		expect(codes(checked({ rules: [] }))).toEqual(['FIELD_INVALID nodes[4].config.rules']);
		const many = Array.from({ length: CHECK_LIMITS.rules + 1 }, (_, index) => ({ id: `r${index}`, kind: 'git', test: 'clean' }));
		expect(codes(checked({ since: undefined, rules: many }))).toEqual(['FIELD_INVALID nodes[4].config.rules']);
		expect(codes(checked({ since: undefined, rules: [{ id: 'a', kind: 'git', test: 'clean' }, { id: 'a', kind: 'git', test: 'clean' }] }))).toEqual([
			'DUPLICATE_ID nodes[4].config.rules[1].id',
		]);
		// A field of another kind is refused, not dropped: dropping `exists: false` turns the rule around.
		expect(codes(checked({ since: undefined, rules: [{ id: 'clean', kind: 'git', test: 'clean', exists: false }] }))).toEqual([
			'UNKNOWN_FIELD nodes[4].config.rules[0].exists',
		]);
		expect(codes(checked({ rules: [{ id: 'push', kind: 'didNot', tool: 'Bash', afterLastChange: true }] }))).toEqual([
			'UNKNOWN_FIELD nodes[4].config.rules[0].afterLastChange',
		]);
		expect(codes(checked({ rules: [{ id: 'Push', kind: 'nope' }] }))).toEqual([
			'FIELD_INVALID nodes[4].config.rules[0].id',
			'FIELD_INVALID nodes[4].config.rules[0].kind',
		]);
	});

	it('[TC-PDFLOW-204] ran and didNot name a tool; only the shell tool has a command to match; atLeast is 1 to 500', () => {
		const problems = (rule: Record<string, unknown>): string[] => checkRuleProblems(rule).map((problem) => `${problem.code} ${problem.field}`);
		expect(problems({ id: 'a', kind: 'ran' })).toEqual(['FIELD_REQUIRED tool']);
		expect(problems({ id: 'a', kind: 'ran', tool: '--exec' })).toEqual(['FIELD_INVALID tool']);
		expect(problems({ id: 'a', kind: 'ran', tool: 'Edit', command: 'x' })).toEqual(['FIELD_INVALID command']);
		expect(problems({ id: 'a', kind: 'ran', tool: 'mcp__github__create_pull_request' })).toEqual([]);
		expect(problems({ id: 'a', kind: 'ran', tool: 'Bash', atLeast: 0 })).toEqual(['FIELD_INVALID atLeast']);
		expect(problems({ id: 'a', kind: 'ran', tool: 'Bash', atLeast: CHECK_LIMITS.atLeast })).toEqual([]);
		expect(problems({ id: 'a', kind: 'ran', tool: 'Bash', atLeast: CHECK_LIMITS.atLeast + 1 })).toEqual(['FIELD_INVALID atLeast']);
		expect(problems({ id: 'a', kind: 'ran', tool: 'Bash', afterLastChange: 'yes' })).toEqual(['FIELD_INVALID afterLastChange']);
	});

	it('[TC-PDFLOW-205] git rules: a branch pattern, a base and a range for ahead, a remote and a branch name, never a URL or an option', () => {
		const problems = (rule: Record<string, unknown>): string[] => checkRuleProblems({ id: 'g', kind: 'git', ...rule }).map((problem) => `${problem.code} ${problem.field}`);
		expect(problems({})).toEqual(['FIELD_REQUIRED test']);
		expect(problems({ test: 'branch' })).toEqual(['FIELD_REQUIRED pattern']);
		expect(problems({ test: 'ahead', base: 'origin/main' })).toEqual(['FIELD_REQUIRED min']);
		expect(problems({ test: 'ahead', base: 'origin/main', min: 1 })).toEqual([]);
		expect(problems({ test: 'ahead', base: 'origin/main', min: 3, max: 2 })).toEqual(['FIELD_INVALID max']);
		expect(problems({ test: 'ahead', base: '--upload-pack=x', max: 2 })).toEqual(['FIELD_INVALID base']);
		expect(problems({ test: 'ahead', base: 'main..HEAD', max: 2 })).toEqual(['FIELD_INVALID base']);
		expect(problems({ test: 'remoteBranch', remote: 'origin', branch: 'fix/one', exists: false })).toEqual([]);
		expect(problems({ test: 'remoteBranch', remote: 'git@example.com:a/b.git', branch: 'x' })).toEqual(['FIELD_INVALID remote']);
		expect(problems({ test: 'remoteBranch', remote: 'origin', branch: 'x.lock' })).toEqual(['FIELD_INVALID branch']);
	});

	it('[TC-PDFLOW-206] a pattern the host cannot run is refused at save: lookaround, backreferences, atomic groups, too long, too big once its repeats are spelled out', () => {
		expect(patternProblem('^bun run test\\b')).toBeNull();
		expect(patternProblem('(?i)git\\s+push')).toBeNull();
		expect(patternProblem('(?P<verb>push|fetch)')).toBeNull();
		expect(patternProblem('[[:alpha:]]+')).toBeNull();
		expect(patternProblem('^(\\d+\\.){3}\\d+$')).toBeNull();
		expect(patternProblem('git(?= push)')).toBe('lookaround');
		expect(patternProblem('(?<!no )push')).toBe('lookaround');
		expect(patternProblem('(a)\\1')).toBe('backreference');
		expect(patternProblem('(?<v>a)\\k<v>')).toBe('backreference');
		expect(patternProblem('(?>a+)b')).toBe('atomic');
		expect(patternProblem('a++')).toBe('atomic');
		expect(patternProblem('x'.repeat(CHECK_LIMITS.pattern + 1))).toBe('length');
		expect(patternProblem('')).toBe('length');
		// The hostile ones: small to write, big once compiled. Go itself refuses the nested product; the
		// flat one it would compile to 5,000 steps.
		expect(patternProblem('((a{100}){100}){100}')).toBe('size');
		expect(patternProblem('[a-z]{1000}[a-z]{1000}[a-z]{1000}[a-z]{1000}[a-z]{1000}')).toBe('size');
		expect(patternProblem('(x{40}){30}')).toBe('size');
		expect(patternProblem('(x{30}){20}')).toBeNull();
		expect(patternProblem('a{2,1}')).toBe('syntax');
		expect(patternProblem('(unclosed')).toBe('syntax');
		expect(patternProblem('*nothing')).toBe('syntax');
		// The definition names the field and why.
		const issues = issuesOf(checked({ rules: [{ id: 'tests', kind: 'ran', tool: 'Bash', command: 'test(?=s)' }] }));
		expect(issues).toEqual([expect.objectContaining({ code: 'CHECK_PATTERN_INVALID', path: 'nodes[4].config.rules[0].command', nodeId: 'check' })]);
		expect(issues[0]?.message).toContain('lookahead');
	});

	it('[TC-PDFLOW-207] the branch: a rule that failed outright wins over one the record could not answer, and a missing verdict fails', () => {
		const rules = [{ id: 'tests' }, { id: 'branch' }];
		expect(sessionCheckBranch(rules, [{ id: 'tests', passed: true, reason: 'ran', count: 2 }, { id: 'branch', passed: true, reason: 'branch-matches' }])).toBe('pass');
		expect(sessionCheckBranch(rules, [{ id: 'tests', passed: false, reason: 'no-hook' }, { id: 'branch', passed: true, reason: 'branch-matches' }])).toBe('no-record');
		expect(sessionCheckBranch(rules, [{ id: 'tests', passed: false, reason: 'no-hook' }, { id: 'branch', passed: false, reason: 'branch-differs' }])).toBe('fail');
		expect(sessionCheckBranch(rules, [{ id: 'tests', passed: false, reason: 'record-unreadable' }, { id: 'branch', passed: false, reason: 'time-limit' }])).toBe('fail');
		expect(sessionCheckBranch(rules, [{ id: 'tests', passed: true, reason: 'ran' }])).toBe('fail');
		// A reason this build does not know is not a pass.
		expect(sessionCheckBranch([{ id: 'tests' }], [{ id: 'tests', passed: false, reason: 'from-the-future' }])).toBe('fail');
	});

	it('[TC-PDFLOW-208] a verdict reads as one sentence key with counts, never anything but the rule\'s own settings', () => {
		const rule = { id: 'tests', kind: 'ran' as const, tool: 'Bash', command: 'secret-looking', atLeast: 2, afterLastChange: true };
		const sentence = checkSentence(rule, { id: 'tests', passed: false, reason: 'not-after-change', count: 1 });
		expect(sentence).toEqual({ key: 'not-after-change', values: { id: 'tests', count: 1, reason: 'not-after-change', tool: 'Bash', atLeast: 2 } });
		expect(JSON.stringify(sentence)).not.toContain('secret-looking');
		expect(checkSentence(undefined, { id: 'x', passed: false, reason: 'from-the-future' }).key).toBe('unknown');
	});

	it('[TC-PDFLOW-385] a clean rule may look at only what the run changed, after the run\'s first start or prompt on the session', () => {
		const run = { id: 'mine', kind: 'git', test: 'clean', scope: 'run' };
		expect(checkRuleFields('git', 'clean')).toEqual(['id', 'kind', 'test', 'scope']);
		expect(checkRuleProblems(run)).toEqual([]);
		expect(checkRuleProblems({ ...run, scope: 'folder' })).toEqual([]);
		expect(checkRuleProblems({ ...run, scope: 'all' }).map((problem) => problem.field)).toEqual(['scope']);
		// The scope is a clean rule's only: elsewhere it is a field the rule does not read.
		expect(codes(checked({ since: undefined, rules: [{ id: 'b', kind: 'git', test: 'branch', pattern: '^x', scope: 'run' }] }))).toEqual(['UNKNOWN_FIELD nodes[4].config.rules[0].scope']);

		// The prompt before the check takes the note: it saves, and the prompt is asked to note.
		const prompted = checked({ since: undefined, rules: [run] });
		expect(codes(prompted)).toEqual([]);
		const parsed = parseWorkflow(prompted);
		if (!parsed.ok) throw new Error('did not parse');
		const node = (id: string) => parsed.definition.nodes.find((candidate) => candidate.id === id)!;
		expect(startNeedsNote(parsed.definition, node('ask'))).toBe(true);
		expect(startNeedsNote(parsed.definition, node('wait'))).toBe(false);
		// A run that never asks takes no note.
		const folder = parseWorkflow(checked({ since: undefined, rules: [{ id: 'all', kind: 'git', test: 'clean' }] }));
		if (!folder.ok) throw new Error('did not parse');
		expect(startNeedsNote(folder.definition, folder.definition.nodes.find((candidate) => candidate.id === 'ask')!)).toBe(false);

		// Nothing that starts or prompts the session before the check: nothing to compare with.
		const bare = checked({ since: undefined, rules: [run] });
		(bare.nodes as Record<string, unknown>[]).splice(2, 1);
		(bare.edges as Record<string, unknown>[]).splice(1, 2, { id: 'e2', from: 'pick', to: 'wait', when: 'success' });
		expect(codes(bare)).toEqual(['CHECK_START_REQUIRED nodes[3].config.rules']);
		// A start before it on another session does not count.
		const other = checked({ since: undefined, rules: [run], session: 'pick' }, {
			nodes: [
				{ id: 'pick2', type: 'session.pick', config: { want: 'shell' }, position: at },
				{ id: 'start2', type: 'agent.start', config: { session: 'pick2', program: 'claude' }, position: at },
			],
			edges: [
				{ id: 'e6', from: 'start', to: 'pick2', when: 'success' },
				{ id: 'e7', from: 'pick2', to: 'start2', when: 'success' },
				{ id: 'e8', from: 'start2', to: 'check', when: 'success' },
			],
		});
		(other.nodes as Record<string, unknown>[]).splice(2, 1);
		(other.nodes as { id: string; config: Record<string, unknown> }[]).find((candidate) => candidate.id === 'done')!.config.session = 'pick';
		(other.edges as Record<string, unknown>[]).splice(1, 2, { id: 'e2', from: 'pick', to: 'wait', when: 'success' });
		expect(codes(other)).toEqual(['CHECK_START_REQUIRED nodes[3].config.rules']);
	});

	it('[TC-PDFLOW-386] the run rule\'s answers branch and read as sentences; an older agent\'s whole-folder clean is not a pass', () => {
		const rules = [{ id: 'mine', kind: 'git', test: 'clean', scope: 'run' } as const];
		const branch = (reason: string, passed: boolean) => sessionCheckBranch(rules, [runVerdict(rules[0], { id: 'mine', passed, reason, count: 2 }, false)]);
		expect(branch('run-clean', true)).toBe('pass');
		for (const reason of ['run-uncommitted', 'run-unpushed', 'run-no-upstream']) expect(branch(reason, false)).toBe('fail');
		for (const reason of ['run-start-unknown', 'run-start-partial']) {
			expect(CHECK_NO_RECORD_REASONS).toContain(reason);
			expect(branch(reason, false)).toBe('no-record');
		}
		// An agent that predates the scope answered for the whole folder.
		const clean = runVerdict(rules[0], { id: 'mine', passed: true, reason: 'clean', count: 0 }, false);
		expect(clean).toEqual({ id: 'mine', passed: false, reason: 'clean', count: 0, wholeFolder: true });
		expect(sessionCheckBranch(rules, [clean])).toBe('no-record');
		expect(checkSentence(rules[0], clean).key).toBe('clean-whole-folder');
		const dirty = runVerdict(rules[0], { id: 'mine', passed: false, reason: 'dirty', count: 3 }, false);
		expect(sessionCheckBranch(rules, [dirty])).toBe('fail');
		expect(checkSentence(rules[0], dirty)).toEqual({ key: 'dirty-whole-folder', values: { id: 'mine', count: 3, reason: 'dirty' } });
		// The same answers to a whole-folder rule are what they always were.
		const plain = { id: 'all', kind: 'git', test: 'clean' } as const;
		expect(runVerdict(plain, { id: 'all', passed: true, reason: 'clean' }, false)).toEqual({ id: 'all', passed: true, reason: 'clean' });
		expect(sessionCheckBranch([plain], [{ id: 'all', passed: true, reason: 'clean' }])).toBe('pass');
		// A dry run takes no note, and says so.
		const dry = runVerdict(rules[0], { id: 'mine', passed: false, reason: 'run-start-unknown' }, true);
		expect(checkSentence(rules[0], dry).key).toBe('run-start-unknown-dry-run');
		expect(checkSentence(rules[0], runVerdict(rules[0], { id: 'mine', passed: false, reason: 'run-start-unknown' }, false)).key).toBe('run-start-unknown');
		expect(checkSentence(rules[0], { id: 'mine', passed: false, reason: 'run-unpushed', count: 4 })).toEqual({ key: 'run-unpushed', values: { id: 'mine', count: 4, reason: 'run-unpushed' } });
	});
});
