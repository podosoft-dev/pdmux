import { describe, expect, it } from 'vitest';
import { agentStartIssues, aiProgramProblems, hasSkipFlag, programCapsOfSpec, startAsksNothing, type AiProgramSpec } from '../src/index.js';

/** A program an organization defines cannot hold a flag that skips approvals anywhere but in the arguments of its bypass modes. */

function spec(overrides: Partial<AiProgramSpec> = {}): AiProgramSpec {
	return {
		id: 'claude', label: 'Claude', command: 'claude', modelArgs: ['--model', '{}'], effortArgs: ['--effort', '{}'], efforts: [], models: [],
		acceptEditsArgs: ['--permission-mode', 'acceptEdits'], planArgs: ['--permission-mode', 'plan'], bypassArgs: ['--dangerously-skip-permissions'],
		planBypassArgs: ['--permission-mode', 'plan', '--allow-dangerously-skip-permissions'], autoArgs: ['--permission-mode', 'auto'],
		processNames: [], listModels: [], readyPattern: '^> ', paste: true, ...overrides,
	};
}
const hidden = (overrides: Partial<AiProgramSpec>): string[] => aiProgramProblems(spec(overrides)).filter((problem) => problem.code === 'AI_PROGRAM_ARGS_SKIP_APPROVALS').map((problem) => problem.field);

describe('a flag that skips approvals under a milder name', () => {
	it('[TC-PDAUTO-443] is named by its field, as a flag, with = and its value, and with the value as the next word', () => {
		expect(aiProgramProblems(spec())).toEqual([]);
		expect(hidden({ planArgs: ['--permission-mode', 'plan', '--dangerously-skip-permissions'] })).toEqual(['planArgs']);
		expect(hidden({ autoArgs: ['--allow-dangerously-skip-permissions'] })).toEqual(['autoArgs']);
		expect(hidden({ acceptEditsArgs: ['--permission-mode', 'bypassPermissions'] })).toEqual(['acceptEditsArgs']);
		expect(hidden({ acceptEditsArgs: ['--permission-mode=bypassPermissions'] })).toEqual(['acceptEditsArgs']);
		expect(hidden({ modelArgs: ['--model', '{}', '--dangerously-skip-permissions'], effortArgs: ['--effort', '{}', '--dangerously-skip-permissions=true'] })).toEqual(['modelArgs', 'effortArgs']);
		// A value a workflow fills in, or that the next part of the command line gives, can be that one.
		expect(hidden({ effortArgs: ['--permission-mode', '{}'] })).toEqual(['effortArgs']);
		expect(hidden({ effortArgs: ['--permission-mode={}'], modelArgs: ['{}', '--permission-mode'] })).toEqual(['modelArgs', 'effortArgs']);
	});

	it('[TC-PDAUTO-443] goes by the CLI the definition starts, and by every one it knows for a command it does not', () => {
		const gemini = { id: 'gemini', command: '/usr/bin/gemini', bypassArgs: [], planBypassArgs: [], autoArgs: [], acceptEditsArgs: ['--approval-mode', 'auto_edit'], planArgs: ['--approval-mode', 'plan'] };
		expect(hidden(gemini)).toEqual([]);
		expect(hidden({ ...gemini, acceptEditsArgs: ['--approval-mode', 'yolo'] })).toEqual(['acceptEditsArgs']);
		expect(hidden({ id: 'work', command: '/opt/bin/codex', autoArgs: ['--dangerously-bypass-approvals-and-sandbox'] })).toEqual(['autoArgs']);
		// opencode's flag says nothing of the kind to Claude Code, and may to a wrapper of either.
		expect(hidden({ autoArgs: ['--auto'] })).toEqual([]);
		expect(hidden({ id: 'work', command: 'opencode', autoArgs: ['--auto'] })).toEqual(['autoArgs']);
		expect(hidden({ id: 'work', command: 'my-wrapper', autoArgs: ['--auto'] })).toEqual(['autoArgs']);
		expect(hasSkipFlag(['--automatic', '--approval-mode', 'plan', 'yolo'])).toBe(false);
	});

	it('[TC-PDAUTO-443] makes a start of a stored definition ask for the permission to bypass, in the parts that hold it alone', () => {
		const program = programCapsOfSpec(spec({ planArgs: ['--dangerously-skip-permissions'], effortArgs: ['--effort', '{}', '--dangerously-skip-permissions'] }), true, true);
		const asks = (config: Record<string, string>): boolean => !startAsksNothing({ program: 'claude', ...config }, [program]);
		expect([asks({}), asks({ permissionMode: 'default' }), asks({ permissionMode: 'acceptEdits', model: 'opus' }), asks({ permissionMode: 'auto' })]).toEqual([true, true, true, true]);
		expect([asks({ permissionMode: 'plan' }), asks({ effort: 'high' }), asks({ permissionMode: 'cli', effort: 'high' }), asks({ permissionMode: 'bypass' })]).toEqual([false, false, false, false]);
		// A definition that takes the model as a bare word takes a flag there as well.
		expect(asks({ model: '--dangerously-skip-permissions' })).toBe(false);
		expect(startAsksNothing({ program: 'codex', permissionMode: 'plan' }, [program])).toBe(false);

		const issues = (config: Record<string, string>, allowBypass?: boolean): string[] => agentStartIssues(
			{ nodes: [{ id: 'launch', type: 'agent.start', config: { program: 'claude', ...config }, position: { x: 0, y: 0 } }], ...(allowBypass === undefined ? {} : { allowBypass }) }, [program],
		).map((issue) => `${issue.path} ${issue.code}`);
		expect(issues({ permissionMode: 'plan' })).toEqual(['nodes[0].config.permissionMode BYPASS_NOT_ALLOWED']);
		expect(issues({ permissionMode: 'plan' }, false)).toEqual(['nodes[0].config.permissionMode BYPASS_NOT_ALLOWED']);
		expect(issues({ permissionMode: 'plan' }, true)).toEqual([]);
		expect(issues({ permissionMode: 'acceptEdits' })).toEqual([]);
		// `parseWorkflow` says it of a mode that has the name.
		expect(issues({ permissionMode: 'bypass' })).toEqual([]);
	});
});
