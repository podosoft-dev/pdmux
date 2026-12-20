import { describe, expect, it } from 'vitest';
import { countActivity, describeActivity, hostNow, isFreeSession, sessionPhase, slotActivity, type GridHost, type TerminalSlot } from '../src/index.js';

const NOW = 1_784_000_000_000;
const since = NOW / 1000 - 185;

describe('session activity', () => {
	it.each([['3 minutes behind', 180], ['3 minutes ahead', -180]])('[TC-PDAUTO-556] how long a session has been in a state is told by its host, whose clock is %s', (_name, behind) => {
		const reportedAt = NOW / 1000 - behind;
		const view = (agoSec: number) => describeActivity({ state: 'waiting', profile: 'claude', since: reportedAt - agoSec }, hostNow(reportedAt, NOW));
		expect(view(10)?.age).toMatchObject({ known: true, unit: 'now' });
		expect(view(240)?.age).toMatchObject({ unit: 'minute', value: 4 });
		// A server that does not say when the host reported: the reader's own clock, as before.
		for (const unknown of [null, undefined]) expect(hostNow(unknown, NOW)).toBe(NOW);
	});

	it('[TC-PDAUTO-011] an AI CLI reads by its tone, name, model and time in the state', () => {
		const view = describeActivity({ state: 'busy', source: 'hook', profile: 'claude', program: 'claude', since, model: 'Opus 5.5', effort: 'xhigh' }, NOW);
		expect(view).toMatchObject({ tone: 'working', program: 'Claude', ai: true, model: 'Opus 5.5', effort: 'xhigh' });
		expect(view?.age).toMatchObject({ known: true, unit: 'minute', value: 3 });
		expect(describeActivity({ state: 'waiting', profile: 'codex' }, NOW)).toMatchObject({ tone: 'attention', program: 'Codex', age: { known: false } });
		expect(describeActivity({ state: 'idle', profile: 'opencode' }, NOW)?.tone).toBe('ready');
		expect(describeActivity({ state: 'draft', profile: 'claude' }, NOW)?.tone).toBe('typing');
		// A profile this dashboard does not know still names itself.
		expect(describeActivity({ state: 'idle', profile: 'aider' }, NOW)?.program).toBe('aider');
	});

	it('[TC-PDCOORD-211] a half-typed prompt is not work, however long it stays, and only a running turn is', () => {
		const phase = (state: string, profile = 'claude') => sessionPhase(describeActivity({ state, profile, since }, NOW));
		expect(phase('draft')).toBe('done');
		expect(phase('draft', 'codex')).toBe(phase('idle', 'codex'));
		expect(phase('busy')).toBe('working');
		expect(countActivity([{ name: 'a', activity: { state: 'draft', profile: 'claude' } }], NOW)).toEqual({ working: 0, attention: 0, free: 0 });
	});

	it('[TC-PDAUTO-011] a state nobody knows is never a free terminal, and no activity claims nothing', () => {
		expect(describeActivity({ state: 'compacting', profile: 'claude' }, NOW)?.tone).toBe('ai');
		expect(describeActivity({ state: 'suspended', program: 'vim' }, NOW)).toMatchObject({ tone: 'program', program: 'vim' });
		expect(describeActivity({ state: 'program', program: 'npm' }, NOW)?.tone).toBe('program');
		expect(describeActivity({ state: 'unknown' }, NOW)).toBeNull();
		expect(describeActivity({ state: 'shell' }, NOW)).toMatchObject({ tone: 'free', program: null });
		expect(describeActivity(undefined, NOW)).toBeNull();
		expect(describeActivity(null, NOW)).toBeNull();
		// Model and effort belong to an AI CLI only, and blank says nothing.
		expect(describeActivity({ state: 'busy', profile: 'claude', model: '  ', effort: '' }, NOW)).toMatchObject({ model: null, effort: null });
	});

	it('[TC-PDAUTO-012] a slot finds its session by UUID, tmux id or name, and a host card counts what a person acts on', () => {
		const hosts: GridHost[] = [{
			id: 'h1', name: 'one', online: true,
			sessions: [
				{ backend: 'native', sessionId: 'u-1', name: 'work', activity: { state: 'busy', profile: 'claude' } },
				{ backend: 'tmux', tmuxId: '$3', name: 'ops', activity: { state: 'waiting', profile: 'codex' } },
				{ backend: 'tmux', tmuxId: '$4', name: 'spare', activity: { state: 'shell' } },
				{ backend: 'tmux', tmuxId: '$5', name: 'old' },
			],
		}];
		const slot = (over: Partial<TerminalSlot>): TerminalSlot => ({ id: 's', hostId: 'h1', kind: 'attach', session: null, ...over });
		expect(slotActivity(slot({ backend: 'native', sessionId: 'u-1', session: 'renamed' }), hosts)?.state).toBe('busy');
		expect(slotActivity(slot({ tmuxId: '$3', session: 'ops' }), hosts)?.state).toBe('waiting');
		expect(slotActivity(slot({ session: 'spare' }), hosts)?.state).toBe('shell');
		expect(slotActivity(slot({ session: 'old' }), hosts)).toBeNull();
		expect(slotActivity(slot({ kind: 'shell' }), hosts)).toBeNull();
		expect(slotActivity(slot({ hostId: 'gone', session: 'spare' }), hosts)).toBeNull();
		expect(countActivity(hosts[0]?.sessions, NOW)).toEqual({ working: 1, attention: 1, free: 1 });
		const sessions = hosts[0]?.sessions ?? [];
		expect(sessions.filter((session) => isFreeSession(session, NOW)).map((session) => session.name)).toEqual(['spare']);
	});
});
