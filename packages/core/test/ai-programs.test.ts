import { describe, expect, it } from 'vitest';
import { AI_PROGRAM_IDS, installedPrograms, mayHaveProgram } from '../src/index.js';

describe('[TC-PDAUTO-810] whether a host may have a program', () => {
	it('[TC-PDAUTO-810] not one the agent looks for and did not find; one that a person defined, always', () => {
		expect([mayHaveProgram(['codex'], 'claude'), mayHaveProgram(['codex'], 'codex'), mayHaveProgram(null, 'claude'), mayHaveProgram([], 'our-cli')]).toEqual([false, true, true, true]);
	});
});

describe('[TC-PDAUTO-008] installed AI programs as a host reported them', () => {
	it('[TC-PDAUTO-008] keeps "never said" apart from "found none"', () => {
		expect(installedPrograms(null)).toBeNull();
		expect(installedPrograms(undefined)).toBeNull();
		expect(installedPrograms({ checkedAt: 1, programs: [] })).toEqual([]);
	});

	it('[TC-PDAUTO-008] lists each id once, in the order reported, and survives junk', () => {
		expect(
			installedPrograms({ programs: [{ id: 'codex' }, { id: 'claude' }, { id: 'codex' }, null, { id: 7 }, 'x'] }),
		).toEqual(['codex', 'claude']);
		expect(installedPrograms({ programs: 'nope' })).toEqual([]);
	});

	it('[TC-PDAUTO-008] names the profiles the agent ships', () => {
		expect(AI_PROGRAM_IDS).toEqual(['claude', 'codex', 'opencode', 'gemini']);
	});
});
