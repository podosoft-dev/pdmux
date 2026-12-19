import { describe, expect, it } from 'vitest';
import { cutTextEnd, readableOutput } from '../src/index.js';

describe('the earlier attempts of a command', () => {
	it('[TC-PDAUTO-351] are read whole by other steps', () => {
		const output = { exitCode: 0, previousAttempts: [{ exitCode: 75, stdout: 'not yet' }] };
		expect(readableOutput('host.exec', output)).toEqual(output);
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
