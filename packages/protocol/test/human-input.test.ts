/**
 * A session's activity says what a person's input was (`humanInputBy`), beside when
 * (`humanInputAt`). It is additive in both directions of a version skew: an older agent
 * leaves it out, and a newer agent's source or field is not a schema error.
 */
import { describe, expect, it } from 'vitest';
import { heartbeatSchema, muxActivitySchema, muxHumanInputSchema } from '../src/index.js';

const beat = (activity: Record<string, unknown>) => heartbeatSchema.parse({ ts: 1_784_000_000, sessions: [{ name: 'work', activity }] });

describe('[TC-PDPROTO-034] what a person\'s input was is an optional, open part of the activity', () => {
	it('[TC-PDPROTO-034] parses an older agent\'s activity, with only the time', () => {
		const parsed = beat({ state: 'busy', source: 'hook', humanInputAt: 1_784_000_000 });
		expect(parsed.sessions[0]?.activity?.humanInputAt).toBe(1_784_000_000);
		expect(parsed.sessions[0]?.activity).not.toHaveProperty('humanInputBy');
	});

	it('[TC-PDPROTO-034] keeps the source, the tag and the origin, and takes a source this server has never heard of', () => {
		const prompt = beat({ state: 'busy', source: 'hook', humanInputAt: 1, humanInputBy: { source: 'prompt', tag: 'relay-next', origin: 'typed' } });
		expect(prompt.sessions[0]?.activity?.humanInputBy).toEqual({ source: 'prompt', tag: 'relay-next', origin: 'typed' });
		const newer = beat({ state: 'busy', source: 'hook', humanInputAt: 1, humanInputBy: { source: 'voice', confidence: 0.9 } });
		expect(newer.sessions[0]?.activity?.humanInputBy).toEqual({ source: 'voice' });
	});
});

describe('[TC-PDPROTO-035] the basis is bounded, and has no room for the prompt', () => {
	it('[TC-PDPROTO-035] refuses an empty or long source, tag or origin', () => {
		expect(muxHumanInputSchema.safeParse({ source: '' }).success).toBe(false);
		expect(muxHumanInputSchema.safeParse({ source: 's'.repeat(17) }).success).toBe(false);
		expect(muxHumanInputSchema.safeParse({ source: 'prompt', tag: 't'.repeat(40) }).success).toBe(true);
		expect(muxHumanInputSchema.safeParse({ source: 'prompt', tag: 't'.repeat(41) }).success).toBe(false);
		expect(muxHumanInputSchema.safeParse({ source: 'prompt', origin: '' }).success).toBe(false);
		expect(muxHumanInputSchema.safeParse({ source: 'prompt', origin: 'o'.repeat(41) }).success).toBe(false);
		expect(muxActivitySchema.safeParse({ state: 'busy', source: 'hook', humanInputBy: {} }).success).toBe(false);
	});

	it('[TC-PDPROTO-035] carries nothing but the source, the tag and the origin', () => {
		expect(Object.keys(muxHumanInputSchema.shape).sort()).toEqual(['origin', 'source', 'tag']);
		const parsed = muxHumanInputSchema.parse({ source: 'prompt', text: 'ship it', length: 7 });
		expect(parsed).toEqual({ source: 'prompt' });
	});
});

describe('[TC-PDPROTO-058] a person\'s answer to the CLI\'s question is an optional time beside the input', () => {
	it('[TC-PDPROTO-058] keeps it apart from humanInputAt, and parses an older agent\'s activity without it', () => {
		const parsed = beat({ state: 'waiting', source: 'hook', humanAnswerAt: 1_784_000_001 });
		expect(parsed.sessions[0]?.activity?.humanAnswerAt).toBe(1_784_000_001);
		expect(parsed.sessions[0]?.activity).not.toHaveProperty('humanInputAt');
		expect(beat({ state: 'busy', source: 'hook' }).sessions[0]?.activity).not.toHaveProperty('humanAnswerAt');
		expect(muxActivitySchema.safeParse({ state: 'busy', source: 'hook', humanAnswerAt: 'soon' }).success).toBe(false);
	});
});
