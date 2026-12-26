/**
 * `dispatch` grew two actions (`keys`, `interrupt`), a permission mode (`plan`) and a
 * key list; a session's activity grew what is asked (`ask`) and how a turn ended
 * (`ended`). All of it is additive: a frame from an older agent or server parses as it
 * did, and a newer value that is open (`kind`, `ended`) is not a schema error.
 */
import { describe, expect, it } from 'vitest';
import {
	agentDispatchSchema,
	agentExecSchema,
	aiProfileSchema,
	ASK_TEXT_MAX,
	DISPATCH_KEYS,
	EXEC_STDIN_MAX,
	dispatchResultSchema,
	heartbeatSchema,
	muxActivitySchema,
	muxAskSchema,
} from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

describe('[TC-PDPROTO-021] dispatch keys, interrupt and plan, and what a CLI asks', () => {
	it('[TC-PDPROTO-021] parses the new dispatch shapes', () => {
		const keys = agentDispatchSchema.parse({
			commandId,
			backend: 'tmux',
			tmuxId: '$3',
			action: 'keys',
			keys: ['down', 'down', 'enter'],
			text: 'because the tests pass',
			program: 'claude',
		});
		expect(keys.keys).toEqual(['down', 'down', 'enter']);
		expect(keys.submit).toBe(true);
		const interrupt = agentDispatchSchema.parse({ commandId, backend: 'native', sessionId: commandId, action: 'interrupt' });
		expect(interrupt.action).toBe('interrupt');
		expect(interrupt.keys).toEqual([]);
		const plan = agentDispatchSchema.parse({ commandId, backend: 'tmux', tmuxId: '$1', action: 'start', program: 'claude', permissionMode: 'plan' });
		expect(plan.permissionMode).toBe('plan');
		// Every listed key is accepted, and the list is the one the agent maps.
		expect(agentDispatchSchema.parse({ commandId, backend: 'tmux', action: 'keys', keys: [...DISPATCH_KEYS] }).keys).toHaveLength(DISPATCH_KEYS.length);
		expect(aiProfileSchema.parse({ id: 'x', interrupt: 'ctrl-c' }).interrupt).toBe('ctrl-c');
	});

	it('[TC-PDPROTO-021] parses the new activity shapes, inside a heartbeat and a dispatch result', () => {
		const activity = {
			state: 'waiting',
			source: 'hook',
			profile: 'claude',
			ask: {
				kind: 'question',
				text: 'Which database?',
				questions: [
					{ header: 'Storage', text: 'Which database?', options: [{ label: 'Postgres', description: 'The server one' }, { label: 'SQLite' }], multi: false },
				],
			},
		};
		const heartbeat = heartbeatSchema.parse({ ts: 1, sessions: [{ name: 'work', activity }] });
		expect(heartbeat.sessions[0]?.activity?.ask?.questions[0]?.options).toHaveLength(2);
		expect(dispatchResultSchema.parse({ commandId, code: 'ok', activity }).activity?.ask?.kind).toBe('question');
		const plan = muxAskSchema.parse({ kind: 'plan', text: '1. read\n2. write', path: '/work/plan.md' });
		expect(plan.questions).toEqual([]);
		const permission = muxAskSchema.parse({ kind: 'permission', tool: 'Bash', text: 'make test', truncated: true });
		expect(permission.tool).toBe('Bash');
		// Open strings: a kind or an ending a newer agent adds is not a rejected frame.
		expect(muxAskSchema.safeParse({ kind: 'elicitation' }).success).toBe(true);
		expect(muxActivitySchema.parse({ state: 'idle', source: 'screen', ended: 'interrupt' }).ended).toBe('interrupt');
		expect(muxActivitySchema.safeParse({ state: 'idle', source: 'screen', ended: 'compacted' }).success).toBe(true);
	});

	it('[TC-PDPROTO-021] still parses the shapes an older agent or server sends', () => {
		const old = agentDispatchSchema.parse({ commandId, backend: 'tmux', tmuxId: '$3', action: 'send', text: 'hi' });
		expect(old.keys).toEqual([]);
		expect(old.permissionMode).toBe('default');
		for (const mode of ['default', 'acceptEdits', 'bypass']) {
			expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'start', permissionMode: mode }).success).toBe(true);
		}
		const activity = muxActivitySchema.parse({ state: 'busy', source: 'hook', humanInputAt: 5 });
		expect(activity).not.toHaveProperty('ask');
		expect(activity).not.toHaveProperty('ended');
		expect(aiProfileSchema.parse({ id: 'x' })).not.toHaveProperty('interrupt');
		// An exec without standard input stays one: the key is absent, not an empty string.
		expect(agentExecSchema.parse({ commandId, command: 'true' })).not.toHaveProperty('stdin');
	});

	it('[TC-PDPROTO-021] lets exec pass standard input, within its bound', () => {
		expect(agentExecSchema.parse({ commandId, command: 'cat', stdin: 'hello' }).stdin).toBe('hello');
		expect(agentExecSchema.parse({ commandId, command: 'cat', stdin: '' }).stdin).toBe('');
		expect(agentExecSchema.safeParse({ commandId, command: 'cat', stdin: 'x'.repeat(EXEC_STDIN_MAX) }).success).toBe(true);
		expect(agentExecSchema.safeParse({ commandId, command: 'cat', stdin: 'x'.repeat(EXEC_STDIN_MAX + 1) }).success).toBe(false);
	});

	it('[TC-PDPROTO-061] an exec may name its run, its workflow and its step, and nothing else', () => {
		const context = { runId: commandId, workflowId: '00000000-0000-4000-8000-0000000000b1', nodeId: 'build' };
		const exec = (value: unknown) => agentExecSchema.safeParse({ commandId, command: 'true', context: value });
		expect(exec(context).data?.context).toEqual(context);
		// Not for a workflow: no context at all, not an empty one.
		expect(agentExecSchema.parse({ commandId, command: 'true' })).not.toHaveProperty('context');
		for (const bad of [{ ...context, runId: 'run-1' }, { ...context, workflowId: '' }, { ...context, nodeId: '' }, { ...context, nodeId: 'n'.repeat(65) }, { runId: commandId }, {}]) {
			expect(exec(bad).success, JSON.stringify(bad)).toBe(false);
		}
		expect(exec({ ...context, nodeId: 'n'.repeat(64) }).success).toBe(true);
		// A name of the sender's own is dropped: the frame carries no environment.
		expect(exec({ ...context, env: { LD_PRELOAD: '/x' }, PATH: '/x' }).data?.context).toEqual(context);
	});

	it('[TC-PDPROTO-021] refuses an unknown key name and an unknown action', () => {
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'keys', keys: ['f13'] }).success).toBe(false);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'keys', keys: ['Enter'] }).success).toBe(false);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'keys', keys: Array(33).fill('down') }).success).toBe(false);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'type' }).success).toBe(false);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'start', permissionMode: 'dontAsk' }).success).toBe(false);
		expect(aiProfileSchema.safeParse({ id: 'x', interrupt: 'f13' }).success).toBe(false);
	});

	it('[TC-PDPROTO-021] refuses an ask over its limits', () => {
		const question = { text: 'q', options: [] };
		expect(muxAskSchema.safeParse({ kind: '' }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'k'.repeat(17) }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'plan', text: 'x'.repeat(ASK_TEXT_MAX) }).success).toBe(true);
		expect(muxAskSchema.safeParse({ kind: 'plan', text: 'x'.repeat(ASK_TEXT_MAX + 1) }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'permission', tool: 't'.repeat(65) }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'plan', path: 'p'.repeat(1025) }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: Array(5).fill(question) }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: [{ text: 'q'.repeat(1025) }] }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: [{ text: 'q', header: 'h'.repeat(129) }] }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: [{ text: 'q', options: Array(9).fill({ label: 'a' }) }] }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: [{ text: 'q', options: [{ label: 'a'.repeat(257) }] }] }).success).toBe(false);
		expect(muxAskSchema.safeParse({ kind: 'question', questions: [{ text: 'q', options: [{ label: 'a', description: 'd'.repeat(513) }] }] }).success).toBe(false);
		expect(muxActivitySchema.safeParse({ state: 'idle', source: 'hook', ended: 'e'.repeat(17) }).success).toBe(false);
	});

	it('[TC-PDAUTO-251] an interrupt says whether a question is left alone, and without the field it is as before', () => {
		const interrupt = { commandId: '11111111-1111-4111-8111-111111111111', backend: 'tmux', tmuxId: '$1', action: 'interrupt' };
		expect(agentDispatchSchema.parse(interrupt).busyOnly).toBe(false);
		expect(agentDispatchSchema.parse({ ...interrupt, busyOnly: true }).busyOnly).toBe(true);
		expect(agentDispatchSchema.safeParse({ ...interrupt, busyOnly: 'yes' }).success).toBe(false);
	});

	it('[TC-PDPROTO-021] freezes the key sets of the grown shapes, as additions', () => {
		expect(Object.keys(agentDispatchSchema.shape).sort()).toEqual([
			'acceptBypassWarning', 'acceptFolderTrust', 'action', 'answer', 'askId', 'backend', 'busyOnly', 'commandId', 'cwd', 'effort', 'expectedCliId', 'expectedProfile', 'inlet', 'judgeStartQuestions', 'keys', 'model', 'noteFolder',
			'permissionMode', 'program', 'sessionCreatedAt', 'sessionId', 'submit', 'text', 'timeoutMs', 'tmuxId',
		]);
		expect(Object.keys(dispatchResultSchema.shape).sort()).toEqual([
			'activity', 'bypassWarningAccepted', 'bypassWarningWouldAccept', 'code', 'commandId', 'folderTrustAccepted', 'folderTrustDeclares', 'folderTrustFolder',
			'folderTrustWhy', 'lines', 'message',
		]);
		expect(Object.keys(muxActivitySchema.shape).sort()).toEqual([
			'ask', 'background', 'conversation', 'draftIsLastSent', 'effort', 'ended', 'humanAnswerAt', 'humanInputAt', 'humanInputBy', 'lastOutputAt', 'model', 'permissionMode', 'profile', 'program', 'since', 'source', 'state', 'takesPrompts',
		]);
		expect(Object.keys(muxAskSchema.shape).sort()).toEqual(['id', 'kind', 'mode', 'path', 'questions', 'text', 'tool', 'truncated']);
		expect(agentDispatchSchema.shape.action.options).toEqual(['send', 'start', 'screen', 'keys', 'interrupt']);
	});
});

describe('[TC-PDPROTO-059] an ask names its occurrence, and an answer names the ask it is for', () => {
	const base = { commandId, backend: 'tmux', tmuxId: '$3', action: 'keys' };

	it('[TC-PDPROTO-059] an ask carries an optional id and mode, bounded; absent stays absent', () => {
		const ask = muxAskSchema.parse({ kind: 'permission', tool: 'Bash', text: 'ls', id: 'a1b2', mode: 'auto' });
		expect([ask.id, ask.mode]).toEqual(['a1b2', 'auto']);
		const bare = muxAskSchema.parse({ kind: 'permission', text: 'ls' });
		expect('id' in bare || 'mode' in bare).toBe(false);
		for (const bad of [{ id: '' }, { id: 'x'.repeat(65) }, { mode: '' }, { mode: 'm'.repeat(33) }]) {
			expect(muxAskSchema.safeParse({ kind: 'permission', text: 'ls', ...bad }).success).toBe(false);
		}
	});

	it('[TC-PDPROTO-059] keys take askId and an answer by its act; unknown acts and approvals are refused', () => {
		const parsed = agentDispatchSchema.parse({ ...base, askId: 'a1b2', answer: { act: 'choose', label: 'total' } });
		expect(parsed.askId).toBe('a1b2');
		expect(parsed.answer).toEqual({ act: 'choose', label: 'total' });
		expect(agentDispatchSchema.parse({ ...base, answer: { act: 'approve', approve: 'manual' } }).answer?.approve).toBe('manual');
		for (const bad of [{ askId: '' }, { askId: 'x'.repeat(65) }, { answer: { act: 'always' } }, { answer: { act: 'approve', approve: 'everything' } }]) {
			expect(agentDispatchSchema.safeParse({ ...base, keys: ['enter'], ...bad }).success).toBe(false);
		}
		const plain = agentDispatchSchema.parse({ ...base, keys: ['enter'] });
		expect('askId' in plain || 'answer' in plain).toBe(false);
	});
});
