import { describe, expect, it } from 'vitest';
import { hookNote, hookReadings, hooksBehind, type HookNoteContext } from '../src/index.js';

const BIN = '/opt/pdmux/bin/pdmux-agent';
const NEW: HookNoteContext = { bin: BIN, agentVersion: '0.1.52', os: 'linux' };

function reading(program: Record<string, unknown>) {
	const read = hookReadings({ checkedAt: 1, programs: [{ state: 'installed', version: '1.0.0', ...program }] }, ['claude', 'codex', 'opencode']);
	if (!read?.[0]) throw new Error('no reading');
	return read[0];
}

describe('[TC-PDAGENT-498] hooks that run but reach no session are not called installed', () => {
	it('[TC-PDAGENT-498] Codex: says its hooks run from one shared process, with nothing to run and nobody to call', () => {
		for (const by of ['agent', 'person', 'both', undefined]) {
			const note = hookNote(reading({ id: 'codex', reason: 'no-signal', by, seenAt: 1_780_000_100 }), NEW);
			expect(note, String(by)).toMatchObject({ id: 'codex-shared', unheard: true, needsPerson: false, command: null, noSignal: false, updateAgent: false });
		}
	});

	it('[TC-PDAGENT-498] another CLI gets the general sentence, also when the agent installed them', () => {
		for (const id of ['claude', 'opencode']) {
			const note = hookNote(reading({ id, reason: 'no-signal', by: 'agent', at: 1_780_000_000, seenAt: 1_780_000_100 }), NEW);
			expect(note, id).toMatchObject({ id: 'no-signal', unheard: true, needsPerson: false, command: null });
		}
	});

	it('[TC-PDAGENT-498] is not behind: no chip counts it', () => {
		const readings = hookReadings({ checkedAt: 1, programs: [{ id: 'codex', state: 'installed', reason: 'no-signal' }] }, ['codex']);
		expect(hooksBehind(readings)).toEqual([]);
	});

	it('[TC-PDAGENT-498] only an installed CLI is unheard: a reason on missing hooks keeps its own sentence', () => {
		expect(hookNote(reading({ id: 'claude', state: 'absent', reason: 'no-signal' }), NEW)).toMatchObject({ id: 'other', unheard: false });
		expect(hookNote(reading({ id: 'claude', state: 'partial', reason: 'no-signal' }), NEW).unheard).toBe(false);
	});
});

describe('[TC-PDAGENT-500] the state clears once a hook reaches a session', () => {
	it('[TC-PDAGENT-500] the same CLI without the reason is installed again, with its usual sentence', () => {
		const heard = hookNote(reading({ id: 'claude', by: 'agent', at: 1_780_000_000, seenAt: 1_780_000_200 }), NEW);
		expect(heard).toMatchObject({ id: 'by-agent', unheard: false, command: `${BIN} hooks uninstall` });
		expect(hookNote(reading({ id: 'codex', by: 'person', seenAt: 1_780_000_200 }), NEW)).toMatchObject({ id: 'by-person', unheard: false });
	});
});
