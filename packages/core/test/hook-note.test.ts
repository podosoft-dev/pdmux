import { describe, expect, it } from 'vitest';
import { HOOK_FINDER, hookBinary, hookNote, hookReadings, hookStateHasNewFields, versionAtLeast, type HookNoteContext, type HookNoteId } from '../src/index.js';

const BIN = '/opt/pdmux/bin/pdmux-agent';
const NEW: HookNoteContext = { bin: BIN, agentVersion: '0.1.51' };

function reading(program: Record<string, unknown>, aiPrograms: string[] | null = ['claude', 'codex', 'opencode']) {
	const read = hookReadings({ checkedAt: 1, programs: [{ id: 'claude', state: 'absent', version: '2.1.200', ...program }] }, aiPrograms);
	if (!read?.[0]) throw new Error('no reading');
	return read[0];
}

function pick(program: Record<string, unknown>, context: HookNoteContext = NEW) {
	return hookNote(reading(program), context);
}

describe('[TC-PDWEB-463] one function chooses the sentence and the command of a hook state', () => {
	const rows: Array<[string, Record<string, unknown>, HookNoteId, string | null]> = [
		['installed by the agent', { state: 'installed', by: 'agent', at: 1_780_000_000, seenAt: 1_780_000_100 }, 'by-agent', `${BIN} hooks uninstall`],
		['installed by a person', { state: 'installed', by: 'person' }, 'by-person', null],
		['mixed', { state: 'installed', by: 'both' }, 'both', `${BIN} hooks uninstall`],
		['about to install', { state: 'absent', reason: 'pending' }, 'pending', null],
		['no reason given', { state: 'absent' }, 'other', `${BIN} hooks install`],
		['off on the host', { state: 'absent', reason: 'off-host' }, 'off-host', null],
		['removed on purpose', { state: 'absent', reason: 'removed' }, 'off-account', `${BIN} hooks install`],
		['off by the organization', { state: 'absent', reason: 'off-org' }, 'off-org', null],
		['plugin turned off in Claude', { state: 'installed', reason: 'disabled' }, 'disabled', null],
		['every hook turned off in Claude', { state: 'absent', reason: 'hooks-disabled' }, 'hooks-disabled', null],
		['edited by hand', { state: 'partial', reason: 'edited' }, 'edited', `${BIN} hooks install`],
		['symbolic link', { state: 'absent', reason: 'symlink' }, 'symlink', `${BIN} hooks install`],
		['read only', { state: 'absent', reason: 'read-only' }, 'read-only', null],
		['unreadable settings', { state: 'absent', reason: 'unparseable' }, 'unparseable', null],
		['managed settings', { state: 'absent', reason: 'managed' }, 'managed', null],
		['unsafe folder', { state: 'absent', reason: 'unsafe' }, 'unsafe', null],
		['name taken', { state: 'absent', reason: 'taken' }, 'taken', null],
		['old CLI', { state: 'absent', reason: 'old-cli', version: '2.1.100' }, 'old-cli', 'claude update'],
		['failed', { state: 'absent', reason: 'failed' }, 'failed', `${BIN} hooks install`],
		['a reason this version does not know', { state: 'absent', reason: 'from-the-future' }, 'other', `${BIN} hooks install`],
		['a reason that is not plain characters', { state: 'absent', reason: 'rm -rf /' }, 'other', `${BIN} hooks install`],
	];
	for (const [name, program, id, command] of rows) {
		it(`[TC-PDWEB-463] ${name}`, () => {
			const result = pick(program);
			expect(result.id).toBe(id);
			expect(result.command).toBe(command);
		});
	}

	it('[TC-PDWEB-463] codex needs the person: the command carries the provider, and a file with no signal says so', () => {
		const codex = (program: Record<string, unknown>) => hookNote(reading({ id: 'codex', ...program }), NEW);
		expect(codex({ state: 'absent', reason: 'needs-trust' })).toMatchObject({ id: 'codex-needs-trust', command: `${BIN} hooks install --provider codex`, needsPerson: true });
		expect(codex({ state: 'absent' }).id).toBe('codex-needs-trust');
		expect(codex({ state: 'installed', by: 'person' })).toMatchObject({ id: 'codex-no-signal', command: null });
		expect(codex({ state: 'installed', by: 'person', seenAt: 5 }).id).toBe('by-person');
	});

	it('[TC-PDWEB-463] an agent older than 0.1.51 is told to update, whatever the files say', () => {
		const old = pick({ state: 'absent' }, { bin: undefined, agentVersion: '0.1.50' });
		expect(old).toMatchObject({ id: 'old-agent', updateAgent: true, command: null, minimum: '0.1.51' });
		// No version known and none of the new fields: the same.
		expect(pick({ state: 'partial' }, { bin: undefined, agentVersion: null }).id).toBe('old-agent');
		expect(pick({ state: 'installed' }, { bin: undefined, agentVersion: '0.1.50' }).id).toBe('by-person');
	});

	it('[TC-PDWEB-463] each program that is too old has its own version and its own command', () => {
		expect(pick({ state: 'absent', reason: 'old-cli' })).toMatchObject({ id: 'old-cli', program: 'claude', command: 'claude update', minimum: '2.1.157' });
		expect(pick({ id: 'opencode', state: 'absent', reason: 'old-cli' })).toMatchObject({ id: 'old-cli', program: 'opencode', command: 'opencode upgrade', minimum: '1.18.29' });
		// One this version knows no command for is told nothing made up.
		expect(pick({ id: 'codex', state: 'absent', reason: 'old-cli' })).toMatchObject({ id: 'other', command: `${BIN} hooks install`, minimum: null });
	});

	it('[TC-PDWEB-463] the chip is for something a person can do, not for a choice or a wait', () => {
		const need = (program: Record<string, unknown>) => pick(program).needsPerson;
		expect(need({ state: 'absent', reason: 'off-host' })).toBe(false);
		expect(need({ state: 'absent', reason: 'removed' })).toBe(false);
		expect(need({ state: 'absent', reason: 'disabled' })).toBe(false);
		expect(need({ state: 'absent' })).toBe(false);
		expect(need({ state: 'absent', reason: 'pending' })).toBe(false);
		expect(need({ state: 'installed', by: 'agent' })).toBe(false);
		for (const reason of ['edited', 'symlink', 'read-only', 'managed', 'old-cli', 'failed', 'whatever']) expect(need({ state: 'absent', reason }), reason).toBe(true);
	});

	it('[TC-PDWEB-463] no signal yet is said beside the sentence, only for hooks the agent wrote', () => {
		expect(pick({ state: 'installed', by: 'agent' }).noSignal).toBe(true);
		expect(pick({ state: 'installed', by: 'agent', seenAt: 3 }).noSignal).toBe(false);
		expect(pick({ state: 'installed', by: 'person' }).noSignal).toBe(false);
	});

	it('[TC-PDWEB-463] a state this version does not know is "not checked", with no command', () => {
		expect(pick({ state: 'stale' })).toMatchObject({ id: 'not-checked', command: null, needsPerson: false });
	});
});

describe('[TC-PDWEB-464] a command is built only from a path that cannot hurt a shell', () => {
	it('[TC-PDWEB-464] takes an absolute path of plain characters and nothing else', () => {
		expect(hookBinary('/usr/local/bin/pdmux-agent')).toBe('/usr/local/bin/pdmux-agent');
		expect(hookBinary('/home/a.b/c+d@e/x_y-z')).toBe('/home/a.b/c+d@e/x_y-z');
		for (const bad of ['pdmux-agent', '/a\nb', '/a\u001bb', '', null, 5, '/' + 'x'.repeat(256)]) {
			expect(hookBinary(bad), String(bad)).toBeNull();
		}
		// A path a shell would read more of is kept, and the command quotes it (TC-PDAGENT-505).
		for (const odd of ['/a b', '/a;rm -rf /', '/a$(x)', '/a`x`', "/a'b", '/a"b', '/a|b', '/a&b', '/a>b']) {
			expect(hookBinary(odd), odd).toBe(odd);
		}
	});

	it('[TC-PDWEB-464] quotes the odd path, and finds the agent without one', () => {
		const result = hookNote(reading({ state: 'absent', reason: 'edited' }), { bin: '/a;rm -rf /', agentVersion: '0.1.51' });
		expect(result.command).toBe(`'/a;rm -rf /' hooks install`);
		expect(hookNote(reading({ state: 'absent', reason: 'edited' }), { bin: '/a\nb', agentVersion: '0.1.51' }).command).toBe(`${HOOK_FINDER} hooks install`);
	});

	it('[TC-PDWEB-464] compares versions by number', () => {
		expect(versionAtLeast('0.1.51', '0.1.51')).toBe(true);
		expect(versionAtLeast('0.1.100', '0.1.51')).toBe(true);
		expect(versionAtLeast('0.1.9', '0.1.51')).toBe(false);
		expect(versionAtLeast(null, '0.1.51')).toBeNull();
	});

	it('[TC-PDWEB-464] sees the fields only a newer agent sends', () => {
		expect(hookStateHasNewFields({ checkedAt: 1, programs: [{ id: 'claude', state: 'absent' }] })).toBe(false);
		expect(hookStateHasNewFields({ checkedAt: 1, bin: BIN, programs: [] })).toBe(true);
		expect(hookStateHasNewFields({ checkedAt: 1, programs: [{ id: 'claude', state: 'absent', reason: 'removed' }] })).toBe(true);
	});
});
