import { describe, expect, it } from 'vitest';

import constants from '../schema/constants.json' with { type: 'json' };
import {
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
		expect(Object.keys(sessionCheckVerdictSchema.shape).sort()).toEqual(['count', 'id', 'passed', 'reason']);
		// A reason is a code: no spaces, slashes, quotes or capitals fit.
		for (const reason of ['git push origin main', '/home/user/work', 'Exit code 3', 'called"x']) {
			expect(sessionCheckVerdictSchema.safeParse({ id: 'r', passed: false, reason }).success).toBe(false);
		}
		// Unknown keys do not travel: a verdict parsed from a frame that carried more drops it.
		const parsed = sessionCheckVerdictSchema.parse({ id: 'r', passed: true, reason: 'ran', command: 'git push' } as never);
		expect(Object.keys(parsed)).toEqual(['id', 'passed', 'reason']);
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
});
