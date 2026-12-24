import { describe, expect, it } from 'vitest';
import { aiHosts, aiNamings, aiWarnings, aiLeftWithout, aiNoneLeft, aiNoneMessage, planAis, type AiRecord } from '../src/workflow-ais.js';

const ai = (key: string, enabled = true): AiRecord => ({ id: key, key, label: key, enabled, revision: 1, kind: 'ai', spec: { program: key } });
const list = (members: string[], over: object = {}): AiRecord => ({ id: 'l', key: 'hard', label: 'Hard', enabled: true, revision: 1, kind: 'list', spec: { members, minLeftPct: 10, whenBusy: 'next', whenNone: 'wait', ...over } });
const turns = (name: string, records: AiRecord[]): unknown => planAis(name, records)?.turns.map(({ name: key, why }) => [key, why]);

describe('[TC-PDAUTO-728] the AIs a name stands for', () => {
	it('[TC-PDAUTO-728] are a list’s in its order, one switched off or deleted with that reason', () => {
		expect(turns('hard', [ai('a', false), ai('b'), list(['c', 'a', 'b'])])).toEqual([['c', 'deleted'], ['a', 'disabled'], ['b', null]]);
		expect(turns('a', [ai('a', false)])).toEqual([['a', 'disabled']]);
		expect(turns('hard', [ai('a'), { ...list(['a']), enabled: false }])).toEqual([['hard', 'disabled']]);
		expect(planAis('gone', [ai('a')])).toBeNull();
	});

	it('[TC-PDAUTO-728] one named by itself goes by the defaults, and a list by its own', () => {
		expect(planAis('a', [ai('a')])).toMatchObject({ list: null, minLeftPct: 5, whenBusy: 'wait', whenNone: 'stop' });
		expect(planAis('hard', [ai('a'), list(['a'])])).toMatchObject({ list: 'hard', minLeftPct: 10, whenBusy: 'next', whenNone: 'wait' });
	});

	it('[TC-PDAUTO-729] whether a name still stands for one without another', () => {
		const records = [ai('a'), ai('b'), ai('off', false), list(['a', 'b', 'off'])];
		expect([aiLeftWithout('hard', records, 'a'), aiLeftWithout('a', records, 'a'), aiLeftWithout('hard', [ai('a'), ai('off', false), list(['a', 'off'])], 'a')]).toEqual([true, false, false]);
	});
});

describe('[TC-PDAUTO-729] the names in a definition with blocks', () => {
	const step = (id: string, type: string, config: Record<string, unknown> = {}) => ({ id, type, config, position: { x: 0, y: 0 } });
	const definition = {
		nodes: [step('go', 'trigger.manual'), step('one', 'block.call', { block: 'fix' }), step('two', 'block.call', { block: 'fix' }), step('last', 'agent.run', { ai: 'gone' })],
		blocks: [{ id: 'fix', inputs: [], entry: 'pick', nodes: [step('pick', 'session.pick', { want: 'shell', ai: 'a' }), step('judge', 'agent.judge', { ai: 'local' })], edges: [], exits: [] }],
	};

	it('[TC-PDAUTO-729] has those of a block once for each call, by the id the step runs under', () => {
		expect(aiNamings(definition).map(({ nodeId, name }) => `${nodeId} ${name}`)).toEqual(['one__pick a', 'one__judge local', 'two__pick a', 'two__judge local', 'last gone']);
	});

	it('[TC-PDAUTO-819] warns of a name nothing has, and of an AI the step cannot use, also inside a block', () => {
		expect(aiWarnings(definition, [{ id: 'a', key: 'a', label: 'a', enabled: true, revision: 1, kind: 'ai', spec: { program: 'claude' } }, ai('local')]).map(({ nodeId, code }) => `${nodeId} ${code}`)).toEqual(['one__judge AI_STEP_UNSUPPORTED', 'two__judge AI_STEP_UNSUPPORTED', 'last AI_UNKNOWN']);
	});
});

describe('[TC-PDAUTO-810] the hosts an AI may be used on', () => {
	const on = (hostId: string, leftPct: number | null, usable = true) => ({ hostId, leftPct, usable });
	it('[TC-PDAUTO-810] not one whose account has as little left as the limit; one nobody measured stays', () => {
		const answer = aiHosts([on('a', 5), on('b', 6), on('c', null), on('d', 90, false)], 5);
		expect([answer.why, [...answer.closed]]).toEqual([null, [['a', 'used-up']]]);
		expect([aiHosts([on('a', 5), on('b', 0)], 5).why, aiHosts([on('a', null)], 50).why, aiHosts([on('a', 1)], 0).why]).toEqual(['used-up', null, null]);
		expect([aiHosts([], 5).why, aiHosts([on('a', 90, false)], 5).why]).toEqual(['no-host', 'no-host']);
	});

	it('[TC-PDAUTO-815] nor where it is resting, and nowhere once it rests on two', () => {
		const hosts = [on('a', 90), on('b', 90)];
		expect([...aiHosts(hosts, 5, new Set(['a'])).closed]).toEqual([['a', 'resting']]);
		expect(aiHosts(hosts, 5, new Set(['a'])).why).toBeNull();
		expect(aiHosts(hosts, 5, new Set(['x', 'y'])).why).toBe('resting');
	});

	it('[TC-PDAUTO-825] nor where its program is signed out, and one that is being installed is still to come', () => {
		const out = { ...on('a', 90), signedOut: true };
		const comes = { ...on('b', null, false), installing: true };
		const say = (...args: Parameters<typeof aiHosts>): unknown[] => { const { why, closed, installing } = aiHosts(...args); return [why, [...closed.values()], installing]; };
		expect(say([out, on('b', 90)], 5)).toEqual([null, ['signed-out'], false]);
		expect(say([out], 5)).toEqual(['signed-out', ['signed-out'], false]);
		expect(say([out, on('b', 1)], 5)).toEqual(['signed-out', ['signed-out', 'used-up'], false]);
		expect(say([out, on('b', 90)], 5, new Set(['b']))).toEqual(['resting', ['signed-out', 'resting'], false]);
		expect(say([comes], 5)).toEqual(['installing', [], true]);
		expect(say([comes, out], 5)).toEqual(['signed-out', ['signed-out'], true]);
		// It could not be used there either.
		expect(say([comes], 5, new Set(['b']))).toEqual(['no-host', [], false]);
	});
});

describe('[TC-PDAUTO-730] a step that found no AI', () => {
	it('[TC-PDAUTO-730] does as the list says, and waits for one that is only busy', () => {
		const off = { name: 'a', why: 'disabled' } as const;
		expect([aiNoneLeft([off], 'stop'), aiNoneLeft([off], 'wait'), aiNoneLeft([off, { name: 'b', why: 'busy' }], 'stop'), aiNoneLeft([], 'stop')]).toEqual(['stop', 'wait', 'wait', 'stop']);
		expect(aiNoneMessage('hard', [off, { name: 'b', why: 'used-up' }])).toBe('No AI can be used. a: switched off. b: used up');
	});
});
