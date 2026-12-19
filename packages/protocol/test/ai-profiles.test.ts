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

describe('[TC-PDAUTO-466] the frame of the empty input box', () => {
	it('[TC-PDAUTO-466] is optional and both of its rows, so a profile without one and an agent that does not know it read as before', () => {
		expect(aiProfileSchema.parse({ id: 'x' })).not.toHaveProperty('box');
		expect(aiProfileSchema.parse({ id: 'x', box: { top: '─$', bottom: '─$' } }).box).toEqual({ top: '─$', bottom: '─$' });
		expect(aiProfileSchema.safeParse({ id: 'x', box: { top: '─$' } }).success).toBe(false);
		// A side built before the field strips the key and keeps the profile.
		const claude = AI_PROFILES.find((profile) => profile.id === 'claude');
		expect(claude).toHaveProperty('box');
		const older = aiProfileSchema.omit({ box: true }).parse(claude);
		expect(older).not.toHaveProperty('box');
		expect(older.prompt).toBe(claude?.prompt);
	});

	it('[TC-PDAUTO-466] is told only for a CLI with a prompt, and not for those whose box was not told from a menu', () => {
		expect(AI_PROFILES.filter((profile) => profile.box).map((profile) => profile.id)).toEqual(['claude', 'codex']);
		expect(AI_PROFILES.every((profile) => !profile.box || profile.prompt)).toBe(true);
	});
});

describe('[TC-PDPROTO-023] the claude profile at a narrow width', () => {
	const claude = AI_PROFILES.find((profile) => profile.id === 'claude');
	const rules = claude?.rules ?? [];

	it('[TC-PDPROTO-023] reads a cut status hint and the spinner row as busy, after the waiting rules and before idle', () => {
		expect(rules.map((rule) => rule.state)).toEqual(['waiting', 'waiting', 'waiting', 'waiting', 'busy', 'busy', 'busy', 'idle']);
		// The agent runs these as RE2; these two use nothing JavaScript reads differently.
		const [hint, spinner] = rules.slice(5, 7).map((rule) => new RegExp(rule.pattern, 'u'));
		// Claude Code 2.1.346 at 50 columns with background shells (2026-12-14).
		expect(hint.test('  ⏵⏵ bypass permissions on · 1 shell · esc to i…')).toBe(true);
		expect(hint.test('  ⏵⏵ bypass permissions on · 2 shells · esc to …')).toBe(true);
		expect(hint.test('  ⏵⏵ bypass permissions on · 1 shell · ↓ to man…')).toBe(false);
		expect(spinner.test('✶ Pollinating… (2s · ↓ 198 tokens)')).toBe(true);
		expect(spinner.test('✻ Baked for 4s · done 4:25 AM')).toBe(false);
	});
});
