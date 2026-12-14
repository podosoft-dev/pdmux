/**
 * A session's question through the agent's local endpoint: one `local` request and one
 * `localResult` answer, whatever the operation. The operation name is open so a newer
 * agent's question reaches an older server as a frame it can refuse by name.
 */
import { describe, expect, it } from 'vitest';
import {
	agentDownstreamSchema,
	agentLocalRequestSchema,
	agentLocalResultSchema,
	agentUpstreamSchema,
	localClaimOverlapSchema,
	localClaimSetResultSchema,
	localSessionSchema,
} from '../src/index.js';

const requestId = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const claimId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const tmux = { backend: 'tmux', tmuxId: '$3' } as const;

describe('[TC-PDPROTO-025] a local request is one frame for every operation', () => {
	it('[TC-PDPROTO-025] carries the operation, the session the agent found and the payload of that operation', () => {
		const frame = agentUpstreamSchema.parse({
			type: 'local',
			local: { requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', stage: 'implement' } },
		});
		expect(frame.type).toBe('local');
		if (frame.type !== 'local') return;
		expect(frame.local.claimSet).toEqual({ repo: 'org/app', paths: [], stage: 'implement' });
		expect(frame.local.claimCheck).toBeUndefined();
	});

	it('[TC-PDPROTO-025] accepts an operation it does not know, so a server can answer it by name', () => {
		const parsed = agentLocalRequestSchema.safeParse({ requestId, op: 'grantCheck', session: tmux, grantCheck: { grant: 'x' } });
		expect(parsed.success).toBe(true);
		// The unknown payload is dropped like any unknown field; the server answers LOCAL_OP_UNSUPPORTED.
		expect(parsed.success && 'grantCheck' in parsed.data).toBe(false);
	});

	it('[TC-PDPROTO-025] refuses a request with no session, a free-text operation or a payload past its bounds', () => {
		expect(agentLocalRequestSchema.safeParse({ requestId, op: 'claimCheck', claimCheck: { repo: 'org/app' } }).success).toBe(false);
		expect(agentLocalRequestSchema.safeParse({ requestId, op: 'claim set', session: tmux }).success).toBe(false);
		expect(localSessionSchema.safeParse({ backend: 'tmux', tmuxId: 'main' }).success).toBe(false);
		expect(localSessionSchema.safeParse({ backend: 'screen' }).success).toBe(false);
		const many = Array.from({ length: 51 }, (_, index) => `src/${index}/**`);
		expect(agentLocalRequestSchema.safeParse({ requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', stage: 'plan', paths: many } }).success).toBe(false);
		expect(agentLocalRequestSchema.safeParse({ requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', stage: 'plan', paths: ['x'.repeat(301)] } }).success).toBe(false);
	});

	it('[TC-PDPROTO-025] freezes the request key sets', () => {
		expect(Object.keys(agentLocalRequestSchema.shape).sort()).toEqual(['claimCheck', 'claimRelease', 'claimSet', 'op', 'requestId', 'session']);
		expect(Object.keys(localSessionSchema.shape).sort()).toEqual(['backend', 'sessionId', 'tmuxId']);
	});
});

describe('[TC-PDPROTO-026] a local answer echoes the operation and carries its result', () => {
	it('[TC-PDPROTO-026] answers ok with the payload of the operation, and fills the defaults', () => {
		const frame = agentDownstreamSchema.parse({
			type: 'localResult',
			result: {
				requestId,
				op: 'claimCheck',
				code: 'ok',
				claimCheck: { overlaps: [{ claimId, issue: null, branch: null, stage: 'review', owner: 'api', hostLabel: null, pairs: [{ mine: 'src/**', theirs: 'src/api/**' }] }] },
			},
		});
		expect(frame.type).toBe('localResult');
		if (frame.type !== 'localResult') return;
		expect(frame.result.message).toBe('');
		expect(frame.result.claimCheck?.moreOverlaps).toBe(0);
		expect(frame.result.claimCheck?.overlaps[0]?.truncated).toBe(false);
	});

	it('[TC-PDPROTO-026] refuses with any code and no payload, and needs a code', () => {
		expect(agentLocalResultSchema.parse({ requestId, op: 'claimSet', code: 'LOCAL_RATE_LIMITED' }).claimSet).toBeUndefined();
		expect(agentLocalResultSchema.safeParse({ requestId, op: 'claimSet' }).success).toBe(false);
		expect(agentLocalResultSchema.safeParse({ requestId, op: 'claimSet', code: '' }).success).toBe(false);
	});

	it('[TC-PDPROTO-026] keeps an overlap list small and says how many it left out', () => {
		const overlap = { claimId, issue: null, branch: null, stage: 'plan', owner: 'api', hostLabel: null, pairs: [] };
		const claim = { id: claimId, repo: 'org/app', issue: null, branch: null, paths: [], stage: 'plan', revision: 1, expiresAt: '2026-12-15T00:00:00.000Z' };
		expect(localClaimSetResultSchema.safeParse({ claim, overlaps: Array(101).fill(overlap) }).success).toBe(false);
		expect(localClaimSetResultSchema.parse({ claim, overlaps: [overlap], moreOverlaps: 3 }).moreOverlaps).toBe(3);
		expect(localClaimOverlapSchema.safeParse({ ...overlap, pairs: Array(6).fill({ mine: 'a', theirs: 'a' }) }).success).toBe(false);
	});

	it('[TC-PDPROTO-026] freezes the answer key sets', () => {
		expect(Object.keys(agentLocalResultSchema.shape).sort()).toEqual(['claimCheck', 'claimRelease', 'claimSet', 'code', 'message', 'op', 'requestId']);
		expect(Object.keys(localClaimSetResultSchema.shape).sort()).toEqual(['changed', 'claim', 'created', 'moreOverlaps', 'overlaps']);
	});
});
