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
	localGrantCheckResultSchema,
	localGrantCheckSchema,
	localNoteAckResultSchema,
	localNoteAckSchema,
	localNoteListResultSchema,
	localNoteListSchema,
	localNoteSchema,
	localNoteSendResultSchema,
	localNoteSendSchema,
	LOCAL_NOTES_MAX,
	localSessionSchema,
	LEASE_GRANT_PATTERN,
	LEASE_GRANTS_MAX,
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
		const parsed = agentLocalRequestSchema.safeParse({ requestId, op: 'sessionNote', session: tmux, sessionNote: { text: 'x' } });
		expect(parsed.success).toBe(true);
		// The unknown payload is dropped like any unknown field; the server answers LOCAL_OP_UNSUPPORTED.
		expect(parsed.success && 'sessionNote' in parsed.data).toBe(false);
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
		expect(Object.keys(agentLocalRequestSchema.shape).sort()).toEqual(['claimCheck', 'claimRelease', 'claimSet', 'grantCheck', 'noteAck', 'noteList', 'noteSend', 'noteTargets', 'op', 'requestId', 'session']);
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
		expect(Object.keys(agentLocalResultSchema.shape).sort()).toEqual(['claimCheck', 'claimRelease', 'claimSet', 'code', 'grantCheck', 'message', 'noteAck', 'noteList', 'noteSend', 'noteTargets', 'op', 'requestId']);
		expect(Object.keys(localClaimSetResultSchema.shape).sort()).toEqual(['changed', 'claim', 'created', 'moreOverlaps', 'overlaps']);
	});
});

describe('[TC-PDPROTO-030] a grant check is one name out and one yes or no back', () => {
	it('[TC-PDPROTO-030] asks with a grant name and nothing else, and refuses what is not a name', () => {
		const frame = agentUpstreamSchema.parse({ type: 'local', local: { requestId, op: 'grantCheck', session: tmux, grantCheck: { grant: 'push-main' } } });
		expect(frame.type === 'local' && frame.local.grantCheck).toEqual({ grant: 'push-main' });
		expect(Object.keys(localGrantCheckSchema.shape)).toEqual(['grant']);
		for (const grant of ['Push', 'push main', '-push', '1push', 'a'.repeat(33), '']) {
			expect(localGrantCheckSchema.safeParse({ grant }).success, grant).toBe(false);
		}
		expect(localGrantCheckSchema.safeParse({ grant: `a${'b'.repeat(31)}` }).success).toBe(true);
		expect(LEASE_GRANT_PATTERN.source).toBe('^[a-z][a-z0-9-]{0,31}$');
		expect(LEASE_GRANTS_MAX).toBe(8);
	});

	it('[TC-PDPROTO-030] answers held or not, and nothing that could be kept for later', () => {
		const frame = agentDownstreamSchema.parse({ type: 'localResult', result: { requestId, op: 'grantCheck', code: 'ok', grantCheck: { held: false } } });
		expect(frame.type === 'localResult' && frame.result.grantCheck).toEqual({ held: false });
		expect(Object.keys(localGrantCheckResultSchema.shape)).toEqual(['held']);
		expect(localGrantCheckResultSchema.safeParse({}).success).toBe(false);
	});
});

describe('[TC-PDFLOW-343] a claim frame carries any issue key the server allows', () => {
	it('[TC-PDFLOW-343] takes 200 characters of any kind on the way up and down, and refuses a frame past that', () => {
		const key = `${'o'.repeat(39)}/${'r'.repeat(100)}#1234567`;
		const emoji = '😀'.repeat(200);
		for (const issue of [key, emoji]) {
			const request = { requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', issue, stage: 'plan' } };
			expect(agentLocalRequestSchema.safeParse(request).success).toBe(true);
			const claim = { id: claimId, repo: 'org/app', issue, branch: null, paths: [], stage: 'plan', revision: 1, expiresAt: '2026-12-15T00:00:00.000Z' };
			expect(localClaimSetResultSchema.safeParse({ claim, overlaps: [{ claimId, issue, branch: null, stage: 'plan', owner: 'api', hostLabel: null, pairs: [] }] }).success).toBe(true);
		}
		for (const issue of ['x'.repeat(201), `${emoji}😀`]) {
			expect(agentLocalRequestSchema.safeParse({ requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', issue, stage: 'plan' } }).success).toBe(false);
		}
	});

	it('[TC-PDFLOW-343] counts the repository, the branch and a pattern in characters as the server does, with an emoji at each limit', () => {
		const set = (claimSet: Record<string, unknown>) => agentLocalRequestSchema.safeParse({ requestId, op: 'claimSet', session: tmux, claimSet: { repo: 'org/app', stage: 'plan', ...claimSet } }).success;
		const emoji = (count: number): string => '😀'.repeat(count);
		expect([set({ repo: emoji(200) }), set({ repo: emoji(201) })]).toEqual([true, false]);
		expect([set({ branch: emoji(200) }), set({ branch: emoji(201) })]).toEqual([true, false]);
		expect([set({ paths: [emoji(300)] }), set({ paths: [emoji(301)] })]).toEqual([true, false]);
	});
});

describe('[TC-PDPROTO-036] a note list can ask for the count alone, and lists at most twenty notes', () => {
	const note = { id: requestId, from: { kind: 'session', name: 'w1 (build-2)' }, kind: 'text', text: 'Rebased main; pull before you push.', createdAt: '2026-12-14T10:00:00.000Z' };

	it('[TC-PDPROTO-036] asks with a filter and a limit from 0 (the count, no note) to 20', () => {
		const frame = agentUpstreamSchema.parse({ type: 'local', local: { requestId, op: 'noteList', session: tmux, noteList: { unreadOnly: true, limit: 0 } } });
		expect(frame.type === 'local' && frame.local.noteList).toEqual({ unreadOnly: true, limit: 0 });
		expect(Object.keys(localNoteListSchema.shape).sort()).toEqual(['limit', 'unreadOnly']);
		expect(LOCAL_NOTES_MAX).toBe(20);
		expect(localNoteListSchema.safeParse({}).success).toBe(true);
		for (const limit of [-1, 21, 1.5]) expect(localNoteListSchema.safeParse({ limit }).success, String(limit)).toBe(false);
	});

	it('[TC-PDPROTO-036] answers the notes, the unread count and how many more there are', () => {
		const frame = agentDownstreamSchema.parse({ type: 'localResult', result: { requestId, op: 'noteList', code: 'ok', noteList: { notes: [note], unread: 3 } } });
		expect(frame.type === 'localResult' && frame.result.noteList).toEqual({ notes: [note], unread: 3, more: 0 });
		expect(Object.keys(localNoteListResultSchema.shape).sort()).toEqual(['more', 'notes', 'unread']);
		expect(Object.keys(localNoteSchema.shape).sort()).toEqual(['createdAt', 'from', 'id', 'kind', 'text']);
		expect(localNoteListResultSchema.safeParse({ notes: Array.from({ length: 21 }, () => note), unread: 21 }).success).toBe(false);
		expect(localNoteListResultSchema.safeParse({ notes: [] }).success, 'the count is never left out').toBe(false);
		// Two UTF-16 units for each of the 1000 code points the server allows.
		expect(localNoteSchema.safeParse({ ...note, text: '😀'.repeat(1000) }).success).toBe(true);
		expect(localNoteSchema.safeParse({ ...note, text: 'a'.repeat(2001) }).success).toBe(false);
	});
});

describe('[TC-PDPROTO-037] a note ack names up to twenty notes and answers how many it marked', () => {
	it('[TC-PDPROTO-037] takes 1 to 20 note ids, nothing else', () => {
		const frame = agentUpstreamSchema.parse({ type: 'local', local: { requestId, op: 'noteAck', session: tmux, noteAck: { ids: [requestId] } } });
		expect(frame.type === 'local' && frame.local.noteAck).toEqual({ ids: [requestId] });
		expect(Object.keys(localNoteAckSchema.shape)).toEqual(['ids']);
		expect(localNoteAckSchema.safeParse({ ids: [] }).success).toBe(false);
		expect(localNoteAckSchema.safeParse({ ids: Array.from({ length: 21 }, () => requestId) }).success).toBe(false);
		expect(localNoteAckSchema.safeParse({ ids: ['not-an-id'] }).success).toBe(false);
	});

	it('[TC-PDPROTO-037] answers a count', () => {
		const frame = agentDownstreamSchema.parse({ type: 'localResult', result: { requestId, op: 'noteAck', code: 'ok', noteAck: { marked: 1 } } });
		expect(frame.type === 'localResult' && frame.result.noteAck).toEqual({ marked: 1 });
		expect(Object.keys(localNoteAckResultSchema.shape)).toEqual(['marked']);
	});
});

describe('[TC-PDPROTO-038] a note is sent to a session or to the session that holds a claim', () => {
	it('[TC-PDPROTO-038] names a session, on this host or another, or a claim', () => {
		for (const to of [{ backend: 'tmux', tmuxId: '$4' }, { backend: 'native', sessionId: requestId, hostId: requestId }, { claimId: requestId }]) {
			const frame = agentUpstreamSchema.parse({ type: 'local', local: { requestId, op: 'noteSend', session: tmux, noteSend: { to, text: 'hello' } } });
			expect(frame.type === 'local' && frame.local.noteSend?.to, JSON.stringify(to)).toEqual(to);
		}
		expect(Object.keys(localNoteSendSchema.shape).sort()).toEqual(['text', 'to']);
		// Both or neither is the server's refusal (NOTE_TARGET_INVALID); the frame only bounds each field.
		for (const to of [{ backend: 'screen' }, { claimId: 'c1' }, { backend: 'tmux', tmuxId: '4' }, { hostId: 'h1' }]) {
			expect(localNoteSendSchema.safeParse({ to, text: 'x' }).success, JSON.stringify(to)).toBe(false);
		}
		expect(localNoteSendSchema.safeParse({ to: { claimId: requestId }, text: '' }).success).toBe(false);
		expect(localNoteSendSchema.safeParse({ to: { claimId: requestId }, text: 'a'.repeat(2001) }).success).toBe(false);
	});

	it('[TC-PDPROTO-038] answers the note id and nothing about the target', () => {
		const frame = agentDownstreamSchema.parse({ type: 'localResult', result: { requestId, op: 'noteSend', code: 'ok', noteSend: { id: requestId } } });
		expect(frame.type === 'localResult' && frame.result.noteSend).toEqual({ id: requestId });
		expect(Object.keys(localNoteSendResultSchema.shape)).toEqual(['id']);
	});
});
