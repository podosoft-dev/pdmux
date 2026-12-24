import { describe, expect, it } from 'vitest';
import { agentLocalRequestSchema, agentLocalResultSchema } from '../src/index.js';

const requestId = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const session = { backend: 'tmux', tmuxId: '$3' };
const probe = { provider: 'claude', role: 'assistant', conversationId: 'thread-1', eventId: 'turn-1', createdAt: 1234 };
const append = { ...probe, id: requestId, text: 'Hello' };

describe('[TC-PDCOORD-223] a conversation over the local endpoint', () => {
	it('separates a content-free probe from the authorized text and keeps older requests valid', () => {
		const request = { requestId, op: 'conversationProbe', session };
		expect(agentLocalRequestSchema.parse({ ...request, conversation: probe }).conversation).toEqual(probe);
		expect(agentLocalRequestSchema.safeParse({ ...request, conversation: append }).success).toBe(false);
		expect(agentLocalResultSchema.parse({ requestId, op: request.op, code: 'ok', conversation: { id: requestId } }).conversation?.id).toBe(requestId);
		expect(agentLocalRequestSchema.safeParse({ ...request, op: 'noteList' }).success).toBe(true);
	});

	it('bounds user and assistant text in UTF-16 units', () => {
		const request = { requestId, op: 'conversationAppend', session };
		const valid = (conversation: unknown): boolean => agentLocalRequestSchema.safeParse({ ...request, conversation }).success;
		for (const provider of ['claude', 'codex', 'opencode']) {
			expect(valid({ ...append, provider, role: 'user', text: '😀'.repeat(32768) })).toBe(true);
		}
		for (const bad of [{ provider: 'other' }, { role: 'tool' }, { eventId: 'x'.repeat(129) }, { text: '😀'.repeat(32769) }, { id: '' }]) {
			expect(valid({ ...append, ...bad })).toBe(false);
		}
		expect(valid(probe)).toBe(false);
	});
});
