import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_PROFILES, agentConfigSchema, aiProfileSchema } from '../src/index.js';

const committed = JSON.parse(readFileSync(join(__dirname, '..', 'schema', 'ai-profiles.json'), 'utf8')) as { profiles: unknown[] };

describe('[TC-PDAUTO-006] the built-in AI profiles', () => {
	it('[TC-PDAUTO-006] are the TS source as the contract reads it, and the committed artefact is that build', () => {
		const parsed = AI_PROFILES.map((profile) => aiProfileSchema.parse(profile));
		expect(parsed.map((profile) => profile.id)).toEqual(['claude', 'codex', 'opencode', 'gemini']);
		// Key order differs (the artefact is sorted); the values may not.
		expect(committed.profiles).toEqual(parsed);
	});

	it('[TC-PDAUTO-006] a server profile the agent cannot compile is still a valid config frame', () => {
		// The agent turns that one profile off and reports it; refusing the frame here would
		// drop every other setting in it with the bad rule.
		const config = agentConfigSchema.parse({
			heartbeatSec: 7,
			aiProfiles: [{ id: 'aider', names: ['aider'], rules: [{ state: 'idle', pattern: '(?P<unclosed' }] }],
		});
		expect(config.heartbeatSec).toBe(7);
		expect(config.aiProfiles[0]).toMatchObject({ id: 'aider', commands: [], listModels: [] });
		expect(agentConfigSchema.parse({}).aiProfiles).toEqual([]);
	});
});
