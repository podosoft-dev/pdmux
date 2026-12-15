/**
 * A start can ask for the CLI's own auto mode: the CLI's classifier judges each action, so it
 * shows no dialog for most of them. It is a mode of the programs that have arguments for it,
 * and it is not one that asks before nothing, so it needs no `allowBypass`.
 */
import { describe, expect, it } from 'vitest';
import { WORKFLOW_PERMISSION_MODES, asksBeforeNothing, type WorkflowNode } from '../src/workflow-definition.js';
import { agentStartIssues, aiProgramProblems, programCapsOf, programCapsOfSpec, type AiProgramSpec } from '../src/workflow-programs.js';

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

const claude = programCapsOf({ id: 'claude', rules: [{ state: 'idle' }], launch: { permission: [{ mode: 'acceptEdits' }, { mode: 'bypass' }, { mode: 'auto' }] } }, { source: 'builtin' });
const codex = programCapsOf({ id: 'codex', rules: [{ state: 'idle' }], launch: { permission: [{ mode: 'acceptEdits' }, { mode: 'bypass' }] } }, { source: 'builtin' });

describe('[TC-PDFLOW-659] auto is a start mode where the program has it, and not one that asks before nothing', () => {
	it('is a start mode that needs no allowBypass', () => {
		expect(WORKFLOW_PERMISSION_MODES).toContain('auto');
		expect(asksBeforeNothing('auto')).toBe(false);
	});

	it('is offered for a program with arguments for it and refused for one without', () => {
		expect(claude.permissions).toContain('auto');
		expect(agentStartIssues(start({ program: 'claude', permissionMode: 'auto' }), [claude])).toEqual([]);
		expect(agentStartIssues(start({ program: 'codex', permissionMode: 'auto' }), [codex]).map((issue) => issue.code)).toEqual(['PROGRAM_PERMISSION_UNSUPPORTED']);
	});

	it("takes an organization's own arguments for it, checked like the other modes", () => {
		expect(programCapsOfSpec(spec({ autoArgs: ['--auto-judge'] }), false).permissions).toEqual(['bypass', 'auto']);
		expect(programCapsOfSpec(spec(), false).permissions).toEqual(['bypass']);
		expect(aiProgramProblems(spec({ autoArgs: ['--auto {}'] })).map((problem) => problem.field)).toEqual(['autoArgs']);
	});
});
