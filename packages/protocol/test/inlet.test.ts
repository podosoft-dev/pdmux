/**
 * A person's words given to an AI CLI by its own means: `takesPrompts` offers it, `inlet` asks for it.
 * Both are additive: an older agent offers nothing, and nothing is asked of it.
 */
import { describe, expect, it } from 'vitest';
import { agentDispatchSchema, localNoteListResultSchema, muxActivitySchema } from '../src/index.js';

const send = { commandId: '11111111-1111-4111-8111-111111111111', backend: 'tmux', tmuxId: '$1', action: 'send', text: 'hello' };

describe('[TC-PDCOORD-348] the way in for a person\'s words is optional on both sides', () => {
	it('[TC-PDCOORD-348] an older agent\'s activity offers none, and an ordinary send asks for none', () => {
		expect(muxActivitySchema.parse({ state: 'idle', source: 'hook' })).not.toHaveProperty('takesPrompts');
		expect(agentDispatchSchema.parse(send)).not.toHaveProperty('inlet');
	});

	it('[TC-PDCOORD-348] both are kept when they are said, and only as a yes or a no', () => {
		expect(muxActivitySchema.parse({ state: 'busy', source: 'hook', takesPrompts: true }).takesPrompts).toBe(true);
		expect(agentDispatchSchema.parse({ ...send, inlet: true }).inlet).toBe(true);
		expect(muxActivitySchema.safeParse({ state: 'busy', source: 'hook', takesPrompts: 'yes' }).success).toBe(false);
		expect(agentDispatchSchema.safeParse({ ...send, inlet: 1 }).success).toBe(false);
	});
});

describe('[TC-PDCOORD-336] a note list says whether notes may wake the session', () => {
	it('[TC-PDCOORD-336] an older server says nothing, and nothing is made up for it', () => {
		expect(localNoteListResultSchema.parse({ unread: 1 })).not.toHaveProperty('mayWake');
		expect(localNoteListResultSchema.parse({ unread: 1, mayWake: false }).mayWake).toBe(false);
	});
});
