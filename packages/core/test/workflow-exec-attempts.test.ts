import { describe, expect, it } from 'vitest';
import { cutTextEnd, readableOutput } from '../src/index.js';

describe('the earlier attempts of a command', () => {
	it('[TC-PDAUTO-351] are read whole by other steps', () => {
		const output = { exitCode: 0, previousAttempts: [{ exitCode: 75, stdout: 'not yet' }] };
		expect(readableOutput('host.exec', output)).toEqual(output);
	});

	it('[TC-PDAUTO-490] and a wait for one that was not finished is not among what other steps read', () => {
		const given = { exitCode: 0, stdout: 'built' };
		expect(readableOutput('host.exec', { ...given, pending: { since: '2026-12-16T00:00:00.000Z', calls: 3 } })).toEqual(given);
		// Another kind of step may have a key of that name that is its own.
		expect(readableOutput('http.request', { pending: 1 })).toEqual({ pending: 1 });
	});

	it('[TC-PDAUTO-490] nor is what the engine notes on a step for itself: when it sent the command, and the job it waited for', () => {
		const given = { exitCode: 0, stdout: 'built', previousAttempts: [{ startedAt: '2026-12-16T00:00:00.000Z' }] };
		const marks = { launchedAt: '2026-12-16T00:00:00.000Z', firstStartedAt: '2026-12-16T00:00:00.000Z', job: { id: 'a', stop: { unconfirmed: true } } };
		expect(readableOutput('host.exec', { ...given, ...marks })).toEqual(given);
		expect(readableOutput('agent.run', { answer: 'done', startedAt: '2026-12-16T00:00:01.000Z', job: marks.job })).toEqual({ answer: 'done', startedAt: '2026-12-16T00:00:01.000Z' });
	});

	it('[TC-PDAUTO-586] nor is a command\'s answer that its step has not looked at: what it gave is read where any output has it', () => {
		expect(readableOutput('host.exec', { result: { exitCode: 0, stdout: 'built' }, previousAttempts: [] })).toEqual({ previousAttempts: [] });
		expect(readableOutput('http.request', { result: 1 })).toEqual({ result: 1 });
	});

	it('[TC-PDAUTO-352] the end of a text is cut between characters, and clean', () => {
		expect(cutTextEnd('a😀bc', 3)).toBe('😀bc');
		expect(cutTextEnd('a😀bc', 2)).toBe('bc');
		expect(cutTextEnd('😀😀😀', 2)).toBe('😀😀');
		expect(cutTextEnd('😀'.repeat(5) + 'a', 3)).toBe('😀😀a');
		expect(cutTextEnd('short 😀', 100)).toBe('short 😀');
		expect(cutTextEnd('a\u0000\ud83d', 10)).toBe('a\ufffd');
		expect(cutTextEnd('abc', 0)).toBe('');
		expect(cutTextEnd('', 5)).toBe('');
	});
});
