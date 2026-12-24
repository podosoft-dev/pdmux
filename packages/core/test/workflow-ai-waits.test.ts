import { describe, expect, it } from 'vitest';
import { aiNoneLeft, aiNoneMessage, mayWaitForAi, type AiWait } from '../src/index.js';

/** `held`: the runs that use each AI. Every AI has as many places as it has users here, but for those in `room`. */
const may = (run: string, ai: string, held: Record<string, string[]>, waits: Array<[run: string, ...wants: string[]]>, room: string[] = []): boolean =>
	mayWaitForAi(run, ai, new Map(Object.entries(held).map(([id, runs]) => [id, new Set(runs)])), waits.map(([runId, ...wants]): AiWait => ({ runId, wants })), (id) => !room.includes(id) && (held[id]?.length ?? 0) > 0);

describe('[TC-PDAUTO-828] a run that uses an AI and wants another', () => {
	it('[TC-PDAUTO-828] waits while a run that uses it can go on, and not when they all wait for it in the end', () => {
		expect(may('r1', 'y', { x: ['r1'], y: ['r2'] }, [])).toBe(true);
		expect(may('r1', 'y', { x: ['r1'], y: ['r2'] }, [['r2', 'x']])).toBe(false);
		// Three in a circle; and one of them that could also take an AI with a place free.
		const three = { x: ['r1'], y: ['r2'], z: ['r3'] };
		expect(may('r1', 'y', three, [['r2', 'z'], ['r3', 'x']])).toBe(false);
		expect(may('r1', 'y', three, [['r2', 'z'], ['r3', 'x', 'w']])).toBe(true);
		expect(may('r1', 'y', three, [['r2', 'z']])).toBe(true);
	});

	it('[TC-PDAUTO-828] one of several users that can go on is enough, and a run goes on when all its steps can', () => {
		expect(may('r1', 'y', { x: ['r1'], y: ['r2', 'r3'] }, [['r2', 'x']])).toBe(true);
		expect(may('r1', 'y', { x: ['r1'], y: ['r2'], z: ['r3'] }, [['r2', 'z'], ['r2', 'x']])).toBe(false);
		// A run that waits in a circle of others, which it is no part of, is not waited for either.
		expect(may('r1', 'y', { w: ['r1'], y: ['r2'], x: ['r3'] }, [['r2', 'x'], ['r3', 'y']])).toBe(false);
	});

	it('[TC-PDAUTO-828] ends when that was the last, also with a list that waits, and says why', () => {
		const passed = [{ name: 'one', why: 'held-up' as const }, { name: 'two', why: 'resting' as const }];
		expect([aiNoneLeft(passed, 'wait'), aiNoneLeft([...passed, { name: 'three', why: 'busy' }], 'stop'), aiNoneLeft([passed[1]!], 'wait')]).toEqual(['stop', 'wait', 'wait']);
		expect(aiNoneMessage('all', passed)).toContain('one: the runs that use it wait for an AI this run uses');
	});
});
