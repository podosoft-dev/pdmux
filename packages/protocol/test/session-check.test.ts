import { describe, expect, it } from 'vitest';

import constants from '../schema/constants.json' with { type: 'json' };
import schema from '../schema/protocol.schema.json' with { type: 'json' };
import {
	agentDispatchSchema,
	agentDownstreamSchema,
	agentUpstreamSchema,
	SESSION_CHECK_LIMITS,
	SESSION_CHECK_NO_RECORD,
	SESSION_CHECK_REASONS,
	sessionCheckResultSchema,
	sessionCheckSchema,
	sessionCheckVerdictSchema,
} from '../src/index.js';

const commandId = '6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f';
const since = '0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d';

describe('session check frames', () => {
	it('[TC-PDPROTO-031] carries rules to the agent within the bounds the agent applies', () => {
		const frame = agentDownstreamSchema.parse({
			type: 'sessionCheck',
			check: {
				commandId,
				backend: 'tmux',
				tmuxId: '$3',
				since,
				rules: [
					{ id: 'tests', kind: 'ran', tool: 'Bash', command: '^bun (run )?test', atLeast: 1, afterLastChange: true },
					{ id: 'no-push', kind: 'didNot', tool: 'Bash', command: '\\bgit\\s+push\\b' },
					{ id: 'branch', kind: 'git', test: 'branch', pattern: '^fix/' },
					{ id: 'remote', kind: 'git', test: 'remoteBranch', remote: 'origin', branch: 'fix/issue-42', exists: false },
				],
			},
		});
		expect(frame.type).toBe('sessionCheck');
		if (frame.type !== 'sessionCheck') return;
		expect(frame.check.timeoutMs).toBe(30_000);

		const rule = { id: 'r', kind: 'ran', tool: 'Bash' } as const;
		const base = { commandId, backend: 'native', sessionId: since, rules: [rule] } as const;
		expect(sessionCheckSchema.safeParse({ ...base, rules: [] }).success).toBe(false);
		expect(sessionCheckSchema.safeParse({ ...base, rules: Array.from({ length: SESSION_CHECK_LIMITS.rules + 1 }, (_, i) => ({ ...rule, id: `r${i}` })) }).success).toBe(false);
		expect(sessionCheckSchema.safeParse({ ...base, rules: [{ ...rule, command: 'x'.repeat(SESSION_CHECK_LIMITS.pattern + 1) }] }).success).toBe(false);
		expect(sessionCheckSchema.safeParse({ ...base, rules: [{ ...rule, atLeast: SESSION_CHECK_LIMITS.calls + 1 }] }).success).toBe(false);
		// A ref or a remote that a command line would read as an option, a URL or a path.
		for (const branch of ['-delete', '--upload-pack=x', '/etc']) {
			expect(sessionCheckSchema.safeParse({ ...base, rules: [{ id: 'g', kind: 'git', test: 'remoteBranch', remote: 'origin', branch }] }).success).toBe(false);
		}
		for (const remote of ['-o', 'ssh://host/repo', '../repo', 'git@host:repo']) {
			expect(sessionCheckSchema.safeParse({ ...base, rules: [{ id: 'g', kind: 'git', test: 'remoteBranch', remote, branch: 'main' }] }).success).toBe(false);
		}
	});

	it('[TC-PDPROTO-032] answers with codes and counts only', () => {
		const frame = agentUpstreamSchema.parse({
			type: 'sessionCheckResult',
			result: { commandId, code: 'ok', verdicts: [{ id: 'tests', passed: false, reason: 'not-after-change', count: 2 }] },
		});
		expect(frame.type).toBe('sessionCheckResult');
		// The shapes are frozen: a field that could carry a command, a path or output is a
		// contract change, not a side effect.
		expect(Object.keys(sessionCheckResultSchema.shape).sort()).toEqual(['code', 'commandId', 'message', 'verdicts']);
		expect(Object.keys(sessionCheckVerdictSchema.shape).sort()).toEqual(['count', 'id', 'own', 'passed', 'reason']);
		// A reason is a code: no spaces, slashes, quotes or capitals fit.
		for (const reason of ['git push origin main', '/home/user/work', 'Exit code 3', 'called"x']) {
			expect(sessionCheckVerdictSchema.safeParse({ id: 'r', passed: false, reason }).success).toBe(false);
		}
		// Unknown keys do not travel: a verdict parsed from a frame that carried more drops it.
		const parsed = sessionCheckVerdictSchema.parse({ id: 'r', passed: true, reason: 'ran', command: 'git push' } as never);
		expect(Object.keys(parsed)).toEqual(['id', 'passed', 'reason']);
	});

	it('[TC-PDPROTO-041] looks at what a run changed only when asked, and a frame without the fields is as before', () => {
		const startNote = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
		const run = { id: 'run', kind: 'git', test: 'clean', scope: 'run' } as const;
		const check = sessionCheckSchema.parse({ commandId, backend: 'tmux', tmuxId: '$3', startNote, rules: [run, { id: 'folder', kind: 'git', test: 'clean', scope: 'folder' }] });
		expect(check.startNote).toBe(startNote);
		expect(check.rules.map((rule) => rule.scope)).toEqual(['run', 'folder']);
		// Today's frame: no scope, no note, and nothing filled in for them.
		const today = sessionCheckSchema.parse({ commandId, backend: 'tmux', tmuxId: '$3', rules: [{ id: 'clean', kind: 'git', test: 'clean' }] });
		expect('startNote' in today).toBe(false);
		expect(today.rules[0]).toEqual({ id: 'clean', kind: 'git', test: 'clean' });
		for (const scope of ['all', 'RUN', '', 'session']) {
			expect(sessionCheckSchema.safeParse({ commandId, backend: 'tmux', tmuxId: '$3', rules: [{ ...run, scope }] }).success, scope).toBe(false);
		}
		expect(sessionCheckSchema.safeParse({ commandId, backend: 'tmux', tmuxId: '$3', startNote: 'start', rules: [run] }).success).toBe(false);

		// A start notes the folder only when the server says so.
		const start = { commandId, backend: 'tmux', tmuxId: '$3', action: 'start', program: 'claude' } as const;
		expect(agentDispatchSchema.parse(start).noteFolder).toBe(false);
		expect(agentDispatchSchema.parse({ ...start, noteFolder: true }).noteFolder).toBe(true);
		expect(agentDispatchSchema.safeParse({ ...start, noteFolder: 'yes' }).success).toBe(false);
	});

	it('[TC-PDPROTO-042] names what a run rule finds, says which of it is "cannot tell", and an older agent keeps reading the frames', () => {
		const run = ['run-clean', 'run-uncommitted', 'run-unpushed', 'run-no-upstream', 'run-start-unknown', 'run-start-partial'];
		// Appended, in this order: the list is the agent's too (`allReasons` in its check package).
		expect(SESSION_CHECK_REASONS.slice(-run.length)).toEqual(run);
		expect(SESSION_CHECK_NO_RECORD.filter((reason) => reason.startsWith('run-'))).toEqual(['run-start-unknown', 'run-start-partial']);
		// An agent that predates the fields ignores them rather than dropping the frame.
		const defs = (schema as { $defs: Record<string, { additionalProperties?: unknown }> }).$defs;
		for (const name of ['sessionCheckRule', 'sessionCheck', 'agentDispatch']) {
			expect(defs[name]?.additionalProperties, name).toBe(true);
		}
	});

	it('[TC-PDPROTO-033] states its reasons and limits in one place', () => {
		for (const reason of SESSION_CHECK_REASONS) {
			expect(sessionCheckVerdictSchema.safeParse({ id: 'r', passed: false, reason }).success, reason).toBe(true);
		}
		expect(new Set(SESSION_CHECK_REASONS).size).toBe(SESSION_CHECK_REASONS.length);
		for (const reason of SESSION_CHECK_NO_RECORD) expect(SESSION_CHECK_REASONS).toContain(reason);
		// The agent reads the limits from the generated constants, not from a copy.
		expect((constants as Record<string, unknown>).SESSION_CHECK_LIMITS).toEqual(SESSION_CHECK_LIMITS);
	});

	it('[TC-PDPROTO-062] carries one to four conditions on a tool\'s input, and a frame without them is as before', () => {
		const rule = { id: 'review', kind: 'ran', tool: 'Skill', input: [{ field: 'skill', pattern: '^code-review$' }] };
		const frame = { commandId, backend: 'tmux', tmuxId: '$1', since, rules: [rule] };
		expect(sessionCheckSchema.parse(frame).rules).toEqual([rule]);
		const plain = { id: 'any', kind: 'ran', tool: 'Skill' };
		expect(sessionCheckSchema.parse({ ...frame, rules: [plain] }).rules).toEqual([plain]);
		const withInput = (input: unknown): boolean => sessionCheckSchema.safeParse({ ...frame, rules: [{ ...rule, input }] }).success;
		expect(withInput([])).toBe(false);
		expect(withInput(Array.from({ length: SESSION_CHECK_LIMITS.inputs + 1 }, (_, index) => ({ field: `f${index}`, pattern: 'x' })))).toBe(false);
		expect(withInput([{ field: 'options.deep', pattern: 'x' }])).toBe(false);
		expect(withInput([{ field: 'skill', pattern: 'x'.repeat(SESSION_CHECK_LIMITS.pattern + 1) }])).toBe(false);
		expect(SESSION_CHECK_NO_RECORD).toContain('input-not-recorded');
	});
});
