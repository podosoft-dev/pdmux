/**
 * A start can ask for the CLI's own auto mode, and a session's activity says which mode the
 * CLI's screen shows, so a start can tell a mode the CLI did not take. All of it is additive.
 */
import { describe, expect, it } from 'vitest';
import { AI_PROFILES, agentDispatchSchema, aiProfileSchema, muxActivitySchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

// Claude Code 2.1.347 at 100 columns (2026-12-15): auto mode, and the manual mode it fell back to
// where an administrator's setting turned auto off.
const AUTO_ROW = '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents';
const MANUAL_ROW = '  ⏸ manual mode on · ? for shortcuts                                auto mode disabled by settings';

describe('[TC-PDPROTO-060] auto mode: a start value, the profile flags and the mode a screen shows', () => {
	it('takes auto as a start mode', () => {
		const start = agentDispatchSchema.parse({ commandId, backend: 'tmux', tmuxId: '$1', action: 'start', program: 'claude', permissionMode: 'auto' });
		expect(start.permissionMode).toBe('auto');
	});

	it('gives the built-in Claude Code profile the flag and the footer of auto mode', () => {
		const claude = aiProfileSchema.parse(AI_PROFILES.find((profile) => profile.id === 'claude'));
		const auto = claude.launch?.permission.find((entry) => entry.mode === 'auto');
		expect(auto?.args).toEqual(['--permission-mode', 'auto']);
		const shown = new RegExp(auto?.shown ?? '(?!)', 'u');
		expect(shown.test(AUTO_ROW)).toBe(true);
		expect(shown.test(MANUAL_ROW)).toBe(false);
		const manual = new RegExp(claude.launch?.permission.find((entry) => entry.mode === 'default')?.shown ?? '(?!)', 'u');
		expect(manual.test(MANUAL_ROW)).toBe(true);
		expect(manual.test(AUTO_ROW)).toBe(false);
	});

	it('carries the mode a screen shows in the activity, and an activity without one still parses', () => {
		expect(muxActivitySchema.parse({ state: 'idle', source: 'screen', permissionMode: 'auto' }).permissionMode).toBe('auto');
		expect(muxActivitySchema.parse({ state: 'idle', source: 'screen' }).permissionMode).toBeUndefined();
	});
});
