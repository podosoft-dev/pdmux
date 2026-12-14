import { describe, expect, it } from 'vitest';
import {
	agentStartIssues,
	aiProgramProblems,
	argsOfTemplate,
	programCapsOf,
	programCapsOfSpec,
	type AiProgramSpec,
	type ProgramCaps,
	type WorkflowNode,
} from '../src/index.js';

const claude = programCapsOf(
	{
		id: 'claude',
		rules: [{ state: 'idle' }],
		launch: { model: ['--model', '{}'], effort: ['--effort', '{}'], permission: [{ mode: 'acceptEdits' }, { mode: 'bypass' }] },
	},
	{ source: 'builtin', efforts: ['low', 'high'], models: ['sonnet'] },
);
const opencode = programCapsOf({ id: 'opencode', rules: [{ state: 'idle' }], launch: { model: ['-m', '{}'], permission: [{ mode: 'bypass' }] } }, { source: 'builtin', efforts: ['ignored'] });
const gemini = programCapsOf({ id: 'gemini' }, { source: 'builtin' });

function start(config: Record<string, unknown>): { nodes: WorkflowNode[] } {
	return { nodes: [{ id: 'launch', type: 'agent.start', config, position: { x: 0, y: 0 } }] };
}

function spec(overrides: Partial<AiProgramSpec> = {}): AiProgramSpec {
	return {
		id: 'aider',
		label: 'Aider',
		command: 'aider',
		modelArgs: ['--model', '{}'],
		effortArgs: [],
		efforts: [],
		models: [],
		acceptEditsArgs: [],
		bypassArgs: ['--yes-always'],
		processNames: [],
		listModels: [],
		readyPattern: '^> ',
		paste: false,
		...overrides,
	};
}

describe('[TC-PDFLOW-028] an empty model, effort or permission is the program default', () => {
	it('reads what a profile can take', () => {
		expect(claude).toMatchObject({ label: 'Claude Code', startable: true, detects: true, model: true, effort: true, efforts: ['low', 'high'], permissions: ['acceptEdits', 'bypass'] });
		expect(opencode).toMatchObject({ model: true, effort: false, efforts: [], permissions: ['bypass'] });
		expect(gemini).toMatchObject({ label: 'Gemini CLI', startable: false, detects: false });
	});

	it('passes a start that leaves every choice to the program', () => {
		expect(agentStartIssues(start({ program: 'claude' }), [claude])).toEqual([]);
		expect(agentStartIssues(start({ program: 'opencode', permissionMode: 'default' }), [opencode])).toEqual([]);
	});

	it('refuses what the program has no flag for, on the field', () => {
		const issues = agentStartIssues(start({ program: 'opencode', model: 'x/y', effort: 'high', permissionMode: 'acceptEdits' }), [opencode]);
		expect(issues.map((issue) => [issue.path, issue.code])).toEqual([
			['nodes[0].config.effort', 'PROGRAM_EFFORT_UNSUPPORTED'],
			['nodes[0].config.permissionMode', 'PROGRAM_PERMISSION_UNSUPPORTED'],
		]);
		expect(issues[0]?.nodeId).toBe('launch');
	});

	it('refuses a program that is not defined or cannot be started', () => {
		expect(agentStartIssues(start({ program: 'nope' }), [claude]).map((issue) => issue.code)).toEqual(['PROGRAM_UNKNOWN']);
		expect(agentStartIssues(start({ program: 'gemini', model: 'pro' }), [gemini]).map((issue) => issue.code)).toEqual(['PROGRAM_NOT_STARTABLE']);
		const blind = programCapsOfSpec(spec({ readyPattern: undefined }), false);
		expect(agentStartIssues(start({ program: 'aider' }), [blind]).map((issue) => issue.code)).toEqual(['PROGRAM_NOT_DETECTED']);
	});
});

describe('[TC-PDFLOW-027] an organization defines its own AI programs', () => {
	it('accepts a plain definition', () => {
		expect(aiProgramProblems(spec())).toEqual([]);
		expect(argsOfTemplate('  -c   model_reasoning_effort={} ')).toEqual(['-c', 'model_reasoning_effort={}']);
	});

	it('refuses a shell line, a flag without its value and a value in a mode flag', () => {
		const problems = aiProgramProblems(spec({ id: 'Aider', label: ' ', command: 'aider; rm -rf ~', modelArgs: ['--model'], bypassArgs: ['--level={}'], efforts: ['a b'], readyPattern: '' }));
		expect(problems.map((problem) => [problem.field, problem.code])).toEqual([
			['id', 'AI_PROGRAM_ID_INVALID'],
			['label', 'AI_PROGRAM_LABEL_INVALID'],
			['command', 'AI_PROGRAM_COMMAND_INVALID'],
			['modelArgs', 'AI_PROGRAM_ARGS_NO_VALUE'],
			['bypassArgs', 'AI_PROGRAM_ARGS_INVALID'],
			['efforts', 'AI_PROGRAM_VALUES_INVALID'],
			['readyPattern', 'AI_PROGRAM_PATTERN_INVALID'],
		]);
		expect(aiProgramProblems(spec({ command: '-x' })).map((problem) => problem.code)).toEqual(['AI_PROGRAM_COMMAND_INVALID']);
	});

	it('says what a definition can take', () => {
		const caps: ProgramCaps = programCapsOfSpec(spec(), false);
		expect(caps).toMatchObject({ id: 'aider', label: 'Aider', source: 'custom', startable: true, detects: true, model: true, effort: false, permissions: ['bypass'] });
		expect(programCapsOfSpec(spec({ readyPattern: undefined }), false).detects).toBe(false);
		// An override without screen patterns keeps the built-in's rules.
		expect(programCapsOfSpec(spec({ id: 'claude', readyPattern: undefined }), true, true)).toMatchObject({ source: 'override', detects: true });
		expect(programCapsOfSpec(spec({ id: 'claude', readyPattern: undefined, busyPattern: 'x' }), true, true).detects).toBe(false);
	});
});

describe('[TC-PDFLOW-056] plan mode is a permission a program has arguments for', () => {
	it('parses a plan start, and refuses it for a program without plan arguments', () => {
		const withPlan = programCapsOfSpec(spec({ planArgs: ['--plan'] }), false);
		expect(withPlan.permissions).toEqual(['plan', 'bypass']);
		const without = programCapsOfSpec(spec(), false);
		expect(without.permissions).toEqual(['bypass']);
		expect(agentStartIssues(start({ program: 'aider', permissionMode: 'plan' }), [withPlan])).toEqual([]);
		expect(agentStartIssues(start({ program: 'aider', permissionMode: 'plan' }), [without]).map((issue) => issue.code)).toEqual(['PROGRAM_PERMISSION_UNSUPPORTED']);
		expect(aiProgramProblems(spec({ planArgs: ['--plan {}'] })).map((problem) => problem.field)).toEqual(['planArgs']);
	});
});

describe('[TC-PDFLOW-073] plan first with bypass on offer is a mode of its own', () => {
	it('is offered where a program has arguments for it, after the others', () => {
		const both = programCapsOfSpec(spec({ planArgs: ['--plan'], planBypassArgs: ['--plan', '--may-bypass'] }), false);
		expect(both.permissions).toEqual(['plan', 'bypass', 'planBypass']);
		expect(programCapsOfSpec(spec({ planArgs: ['--plan'] }), false).permissions).toEqual(['plan', 'bypass']);
		expect(agentStartIssues(start({ program: 'aider', permissionMode: 'planBypass' }), [both])).toEqual([]);
		expect(agentStartIssues(start({ program: 'claude', permissionMode: 'planBypass' }), [claude]).map((issue) => issue.code)).toEqual(['PROGRAM_PERMISSION_UNSUPPORTED']);
		expect(aiProgramProblems(spec({ planBypassArgs: ['--plan {}'] })).map((problem) => problem.field)).toEqual(['planBypassArgs']);
	});
});
