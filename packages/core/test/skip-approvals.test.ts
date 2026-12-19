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

	it('[TC-PDAUTO-461] knows the other spellings the CLIs take, and not the ones that still ask', () => {
		const codex = { id: 'codex', command: 'codex', planArgs: [], bypassArgs: [], planBypassArgs: [], acceptEditsArgs: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'], effortArgs: ['-c', 'model_reasoning_effort={}'] };
		expect(hidden({ ...codex, autoArgs: ['--sandbox', 'read-only', '-a', 'on-request', '--approve-for-me'] })).toEqual([]);
		for (const autoArgs of [
			['--yolo'], ['--ask-for-approval', 'never'], ['--ask-for-approval=never'], ['-a', 'never'], ['-anever'], ['-a={}'],
			['-c', 'approval_policy=never'], ['-c', 'approval_policy = "never"'], ['--config=approval_policy="never"'], ["-capproval_policy='never'"], ['-c', 'approval_policy={}'],
			['--sandbox', 'danger-full-access'], ['-s', 'danger-full-access'], ['-c', 'sandbox_mode="danger-full-access"'],
		]) expect(hidden({ ...codex, autoArgs }), autoArgs.join(' ')).toEqual(['autoArgs']);

		const gemini = { id: 'gemini', command: 'gemini', bypassArgs: [], planBypassArgs: [], acceptEditsArgs: [], planArgs: [] };
		expect(hidden({ ...gemini, autoArgs: ['--yolo'], effortArgs: ['-y'] })).toEqual(['effortArgs', 'autoArgs']);
		expect(hidden({ autoArgs: ['--settings', '{"permissions":{"defaultMode":"bypassPermissions"}}'] })).toEqual(['autoArgs']);
		expect(hidden({ autoArgs: ['--settings', '{"permissions":{"defaultMode":"plan"}}'] })).toEqual([]);
	});

	it('[TC-PDAUTO-461] goes by the command, so a wrapper named after one CLI is looked at for all of them', () => {
		const wrapper = { command: 'my-wrapper', bypassArgs: [], planBypassArgs: [], autoArgs: [], acceptEditsArgs: [] };
		expect(hidden({ ...wrapper, id: 'opencode', planArgs: ['--dangerously-skip-permissions'] })).toEqual(['planArgs']);
		expect(hidden({ ...wrapper, id: 'mine', processNames: ['gemini'], planArgs: ['-a', 'never'] })).toEqual(['planArgs']);
		// A known command with another CLI's name beside it is looked at for both.
		expect(hidden({ id: 'opencode', planArgs: ['--auto'], autoArgs: ['--dangerously-skip-permissions'] })).toEqual(['planArgs', 'autoArgs']);
	});

	it('[TC-PDAUTO-461] takes a flag many programs have for what it says elsewhere, in a command it does not know', () => {
		const wrapper = { id: 'mine', command: 'my-cli', modelArgs: ['--model', '{}'], effortArgs: [], bypassArgs: [], planBypassArgs: [], autoArgs: [], acceptEditsArgs: [], planArgs: [] };
		const codex = { ...wrapper, id: 'codex', command: 'codex' };
		for (const args of [['--plan', '-s'], ['-a'], ['--effort', '{}', '-c'], ['--sandbox'], ['--config', '{}'], ['--config={}'], ['-c', '{}'], ['-s', '{}'], ['-a', '{}'], ['-a={}'], ['-c', '{}=never'], ['--sandbox', 'danger-{}']]) {
			expect(hidden({ ...wrapper, planArgs: args }), args.join(' ')).toEqual([]);
			// Codex itself is asked as before: what is not there yet can be the one that skips.
			expect(hidden({ ...codex, planArgs: args }), `codex ${args.join(' ')}`).toEqual(['planArgs']);
		}
		for (const args of [
			['-a', 'never'], ['-anever'], ['-s', 'danger-full-access'], ['--sandbox=danger-full-access'], ['-c', 'approval_policy="never"'], ['--config', 'sandbox_mode=danger-full-access'],
			['-c', 'approval_policy={}'], ['--config', 'approval_policy = "{}"'], ['-csandbox_mode={}'], ['--ask-for-approval', '{}'], ['--ask-for-approval'],
		]) expect(hidden({ ...wrapper, planArgs: args }), args.join(' ')).toEqual(['planArgs']);

		expect(hidden({ ...wrapper, planArgs: ['-yaml'], autoArgs: ['-y=1'], acceptEditsArgs: ['-dy'] })).toEqual([]);
		expect(hidden({ ...wrapper, planArgs: ['-y'] })).toEqual(['planArgs']);
	});

	it('[TC-PDAUTO-461] finds the letter that skips among others of one word, for the CLI that takes them so', () => {
		const gemini = { id: 'gemini', command: 'gemini', modelArgs: ['-m', '{}'], effortArgs: [], bypassArgs: [], planBypassArgs: [], autoArgs: [], acceptEditsArgs: [], planArgs: [] };
		for (const word of ['-dy', '-yd', '-dys', '-y']) expect(hidden({ ...gemini, planArgs: [word] }), word).toEqual(['planArgs']);
		expect(hidden({ ...gemini, planArgs: ['-d', '-s', '--debug-yes', '-m=my-model', 'my-model'] })).toEqual([]);
	});

	it('[TC-PDAUTO-461] looks at the mode in Claude Code\'s settings that a workflow fills in, and not at an empty object there', () => {
		const settings = (value: string): string[] => hidden({ effortArgs: ['--settings', value] });
		for (const value of ['{}', '{"permissions":{"defaultMode":"{}"}}', '{"permissions": {"defaultMode" : "bypass{}"}}', '{"hooks":{},"permissions":{"defaultMode":"{}"}}']) expect(settings(value), value).toEqual(['effortArgs']);
		for (const value of ['{"permissions":{}}', '{"env":{},"permissions":{"defaultMode":"plan"}}', '{"permissions":{"defaultMode":"plan{}"}}', '{"effortLevel":"{}"}', '/etc/settings-{}.json']) expect(settings(value), value).toEqual([]);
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
