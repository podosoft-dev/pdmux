import { describe, expect, it } from 'vitest';
import { hookEventWords, hookFallbacks, hookReadings, stepHookNote } from '../src/index.js';

const state = (program: Record<string, unknown>) => ({ checkedAt: 1, programs: [program] });

describe('[TC-PDFLOW-625] the fallback a step takes for each missing hook event', () => {
	it('[TC-PDFLOW-625] a turn without Interrupt and StopFailure ends on the box (3 s) and the idle notice (60 s)', () => {
		expect(hookFallbacks('agent.wait', ['StopFailure', 'Interrupt'], false)).toEqual([
			{ code: 'boxBack', seconds: 3 },
			{ code: 'idleNotice', seconds: 60 },
		]);
	});
	it('[TC-PDFLOW-625] without the idle notice too, the failed turn ends on a quiet screen after 90 s', () => {
		expect(hookFallbacks('agent.task', ['Notification', 'StopFailure'], false)).toEqual([{ code: 'quietScreen', seconds: 90 }]);
	});
	it('[TC-PDFLOW-625] no hooks at all: the screen alone, and a session check can only answer no-record', () => {
		expect(hookFallbacks('agent.prompt', [], true)).toEqual([{ code: 'screen', seconds: null }]);
		expect(hookFallbacks('session.check', [], true)).toEqual([{ code: 'noRecord', seconds: null }]);
		expect(hookFallbacks('session.check', ['PostToolUseFailure'], false)).toEqual([{ code: 'failedCallUnknown', seconds: null }]);
		expect(hookFallbacks('session.check', ['Interrupt'], false)).toEqual([]);
	});
	it('[TC-PDFLOW-625] a step that does not rest on hooks has none', () => {
		expect(hookFallbacks('host.exec', [], true)).toEqual([]);
		expect(hookFallbacks('agent.judge', ['StopFailure'], false)).toEqual([]);
	});
});

describe('[TC-PDFLOW-626] what a step records about its host\'s hooks', () => {
	it('[TC-PDFLOW-626] partial: n of m, the events the agent named missing, and their fallbacks', () => {
		const note = stepHookNote('agent.wait', 'claude', state({ id: 'claude', state: 'partial', found: 9, expected: 11, version: '2.1.346', missing: ['StopFailure', 'Interrupt'] }));
		expect(note).toEqual({
			program: 'claude',
			state: 'partial',
			found: 9,
			expected: 11,
			missing: ['StopFailure', 'Interrupt'],
			fallbacks: [{ code: 'boxBack', seconds: 3 }, { code: 'idleNotice', seconds: 60 }],
		});
	});
	it('[TC-PDFLOW-626] a partial state without names says the counts and guesses nothing; absent names none and reads the screen', () => {
		expect(stepHookNote('agent.wait', 'claude', state({ id: 'claude', state: 'partial', found: 9, expected: 11, version: '2.1.346' }))).toEqual({ program: 'claude', state: 'partial', found: 9, expected: 11, missing: [], fallbacks: [] });
		expect(stepHookNote('agent.task', 'claude', state({ id: 'claude', state: 'absent', found: 0, expected: 11, version: '2.1.346', missing: ['Stop'] }))).toEqual({ program: 'claude', state: 'absent', found: 0, expected: 11, missing: [], fallbacks: [{ code: 'screen', seconds: null }] });
		expect(hookReadings(state({ id: 'claude', state: 'partial', missing: ['Stop', 7, '', 'Stop', 'x'.repeat(65), 'Interrupt'] }), null)?.[0]?.missing).toEqual(['Stop', 'Interrupt']);
		expect(hookReadings(state({ id: 'claude', state: 'partial' }), null)?.[0]?.missing).toBeNull();
		expect(hookEventWords(['PreToolUse', 'PostToolUse', 'StopFailure', 'SomethingNewer'])).toEqual(['tool', 'endFailed']);
	});
	it('[TC-PDFLOW-626] installed, unknown, never reported, a program without hooks or another step kind: no note', () => {
		expect(stepHookNote('agent.wait', 'claude', state({ id: 'claude', state: 'installed', found: 11, expected: 11, version: '2.1.346' }))).toBeNull();
		expect(stepHookNote('agent.wait', 'claude', state({ id: 'claude', state: 'unknown', version: null }))).toBeNull();
		expect(stepHookNote('agent.wait', 'claude', null)).toBeNull();
		expect(stepHookNote('agent.wait', 'gemini', state({ id: 'claude', state: 'absent', found: 0, expected: 11, version: null }))).toBeNull();
		expect(stepHookNote('host.exec', 'claude', state({ id: 'claude', state: 'absent', found: 0, expected: 8, version: null }))).toBeNull();
		expect(stepHookNote('session.check', 'codex', state({ id: 'codex', state: 'absent', found: 0, expected: 8, version: '0.175.0' }))?.fallbacks).toEqual([{ code: 'noRecord', seconds: null }]);
	});
});
