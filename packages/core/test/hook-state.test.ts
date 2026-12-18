import { describe, expect, it } from 'vitest';
import { HOOK_FINDER, hookInstallCommand, hookKind, hookReadings, hooksBehind, worstHookReading } from '../src/index.js';

const reported = {
	checkedAt: 1,
	programs: [
		{ id: 'claude', state: 'partial', found: 8, expected: 10, version: '2.1.346' },
		{ id: 'codex', state: 'absent', found: 0, expected: 8, version: null },
		{ id: 'opencode', state: 'installed' },
	],
};

describe('[TC-PDHOST-053] the hook state a host reported, read in one place', () => {
	it('[TC-PDHOST-053] keeps "never said" apart from a program whose hooks are absent', () => {
		expect(hookReadings(null, null)).toBeNull();
		expect(hookReadings(undefined, ['claude'])).toBeNull();
		expect(hookReadings({ checkedAt: 1, programs: [] }, null)).toEqual([]);
		expect(hooksBehind(hookReadings(null, ['claude']))).toEqual([]);
	});

	it('[TC-PDHOST-053] reads a state a newer agent adds as unknown, never as absent', () => {
		expect(hookKind('stale')).toBe('unknown');
		expect(hookKind(7)).toBe('unknown');
		expect(hookKind('absent')).toBe('absent');
		const read = hookReadings({ programs: [{ id: 'claude', state: 'stale' }] }, ['claude']);
		expect(read?.[0]?.kind).toBe('unknown');
		expect(hooksBehind(read)).toEqual([]);
	});

	it('[TC-PDHOST-053] counts events, takes a version, and survives junk and repeats', () => {
		const read = hookReadings(
			{ programs: [null, 'x', { id: '' }, { id: 'claude', state: 'partial', found: 8, expected: 10, version: '2.1.346' }, { id: 'claude', state: 'absent' }, { id: 'codex', state: 'absent', found: -1, expected: 1.5 }] },
			null,
		);
		expect(read).toEqual([
			{ id: 'claude', kind: 'partial', found: 8, expected: 10, version: '2.1.346', cliFound: true, missing: null, by: null, at: null, reason: null, seenAt: null },
			{ id: 'codex', kind: 'absent', found: null, expected: null, version: null, cliFound: false, missing: null, by: null, at: null, reason: null, seenAt: null },
		]);
	});

	it('[TC-PDHOST-054] is behind only for partial or absent hooks of a CLI that is on the host', () => {
		// codex reported no version and is not in the installed list: nothing to do about it.
		expect(hooksBehind(hookReadings(reported, ['claude'])).map((reading) => reading.id)).toEqual(['claude']);
		// The host's installed list names it even though `--version` did not answer.
		expect(hooksBehind(hookReadings(reported, ['claude', 'codex'])).map((reading) => reading.id)).toEqual(['claude', 'codex']);
		expect(hooksBehind(hookReadings({ programs: [{ id: 'claude', state: 'installed', version: '2.1.346' }] }, null))).toEqual([]);
		expect(hooksBehind(hookReadings({ programs: [{ id: 'claude', state: 'unknown', version: '2.1.346' }] }, null))).toEqual([]);
	});

	it('[TC-PDHOST-054] names absent before partial for the one chip', () => {
		const behind = hooksBehind(hookReadings(reported, ['claude', 'codex']));
		expect(worstHookReading(behind)?.id).toBe('codex');
		expect(worstHookReading(behind.filter((reading) => reading.kind === 'partial'))?.id).toBe('claude');
		expect(worstHookReading([])).toBeNull();
	});

	it('[TC-PDHOST-053] gives the command a person runs on the host', () => {
		expect(hookInstallCommand()).toBe(`${HOOK_FINDER} hooks install`);
		expect(hookInstallCommand('/opt/pdmux/bin/pdmux-agent')).toBe('/opt/pdmux/bin/pdmux-agent hooks install');
	});
});
