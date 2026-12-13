import { describe, expect, it } from 'vitest';
import { PDMUX_NOTIFY_EVENTS } from '../src/notify-events.js';
import { PERSONAL_NOTICE_KINDS, PERSONAL_ONLY_KINDS, SESSION_FINISHED_MIN_BUSY_MS, stepFinished, type FinishMark } from '../src/personal-notices.js';

const T0 = 1_800_000_000_000;

/** Runs `beats` through the detector and returns the beats (by index) that reported. */
function run(beats: Array<{ at: number; state: string | null; since?: number; key?: string }>): number[] {
	let mark: FinishMark | undefined;
	const reported: number[] = [];
	beats.forEach((beat, index) => {
		const step = stepFinished(mark, beat.key ?? '$1', beat.state ? { state: beat.state, ...(beat.since !== undefined ? { since: beat.since } : {}) } : null, beat.at);
		mark = step.mark;
		if (step.finished) reported.push(index);
	});
	return reported;
}

describe('[TC-PDNOTIFY-011] personal notice kinds', () => {
	it('keeps the personal-only kinds out of the operator events', () => {
		const operator = PDMUX_NOTIFY_EVENTS.map((entry) => entry.event as string);
		for (const kind of PERSONAL_ONLY_KINDS) expect(operator).not.toContain(kind);
		for (const kind of PERSONAL_ONLY_KINDS) expect(PERSONAL_NOTICE_KINDS).toContain(kind);
	});
});

describe('[TC-PDNOTIFY-012] the finished transition', () => {
	it('reports a busy period of at least ten seconds that ends in idle, once', () => {
		expect(run([
			{ at: T0, state: 'idle' },
			{ at: T0 + 1_000, state: 'busy' },
			{ at: T0 + 1_000 + SESSION_FINISHED_MIN_BUSY_MS, state: 'busy' },
			{ at: T0 + 2_000 + SESSION_FINISHED_MIN_BUSY_MS, state: 'idle' },
			{ at: T0 + 3_000 + SESSION_FINISHED_MIN_BUSY_MS, state: 'idle' },
		])).toEqual([3]);
	});

	it('uses the agent-reported start and end of the states', () => {
		const since = T0 / 1000;
		expect(run([
			{ at: T0 + 5_000, state: 'idle' },
			{ at: T0 + 6_000, state: 'busy', since },
			{ at: T0 + 7_000, state: 'idle', since: since + 12 },
		])).toEqual([2]);
	});

	it('reports nothing on first sight, as after an API restart', () => {
		expect(run([{ at: T0, state: 'idle' }])).toEqual([]);
		// Busy on first sight still counts its period: it was seen working.
		expect(run([
			{ at: T0, state: 'busy', since: T0 / 1000 - 60 },
			{ at: T0 + 1_000, state: 'idle' },
		])).toEqual([1]);
	});

	it('reports nothing for a busy period under ten seconds', () => {
		expect(run([
			{ at: T0, state: 'idle' },
			{ at: T0 + 1_000, state: 'busy' },
			{ at: T0 + 10_000, state: 'idle' },
		])).toEqual([]);
		// The threshold is ten seconds, written out: a changed constant must fail here.
		expect(SESSION_FINISHED_MIN_BUSY_MS).toBe(10_000);
	});

	it('does not read waiting then idle as finished', () => {
		expect(run([
			{ at: T0, state: 'idle' },
			{ at: T0 + 1_000, state: 'busy' },
			{ at: T0 + 20_000, state: 'waiting' },
			{ at: T0 + 30_000, state: 'idle' },
		])).toEqual([]);
	});

	it('starts over when the session comes back under a new engine id', () => {
		expect(run([
			{ at: T0, state: 'busy', key: '$1' },
			{ at: T0 + 20_000, state: 'idle', key: '$2' },
		])).toEqual([]);
	});

	it('reports each busy period on its own', () => {
		expect(run([
			{ at: T0, state: 'idle' },
			{ at: T0 + 1_000, state: 'busy' },
			{ at: T0 + 20_000, state: 'idle' },
			{ at: T0 + 21_000, state: 'busy' },
			{ at: T0 + 40_000, state: 'idle' },
		])).toEqual([2, 4]);
	});
});
