import { describe, expect, it } from 'vitest';
import { adoptField, editField, EMPTY_FIELD, isHangul, isHangulDot, releaseField, type FieldInput, type FieldStep } from '../src/index.js';

/** Runs the edits and keeps what a terminal would show: erases take characters off, text adds. */
function type(values: readonly string[], from: FieldInput = EMPTY_FIELD): { state: FieldInput; steps: FieldStep[]; shown: string } {
	let state = from;
	let shown = from.sent;
	const steps: FieldStep[] = [];
	for (const value of values) {
		const step = editField(state, value);
		state = step.state;
		steps.push(step);
		shown = [...shown].slice(0, shown ? [...shown].length - step.erase : 0).join('') + step.send;
	}
	return { state, steps, shown };
}

describe('[TC-PDTERM-224] only the last character waits', () => {
	it('sends the syllable a consonant left and holds the one it joined', () => {
		// One delete, then two characters at once: the final consonant became the next initial.
		const { steps, state } = type(['ㅎ', '', '하', '', '핫', '', '하세', '하', '하셍', '하', '하세요']);
		expect(steps.map((step) => step.send).filter(Boolean)).toEqual(['하', '세']);
		expect(steps.every((step) => step.erase === 0)).toBe(true);
		expect(state).toEqual({ base: '', sent: '하세', held: '요' });
	});

	it('holds a ten-key dot together with the letter it will join', () => {
		for (const dot of ['ㆍ', 'ᆞ', 'ᆢ', '·', '•', '‥', '﹕']) {
			expect(isHangulDot(dot), dot).toBe(true);
			expect(editField(EMPTY_FIELD, `가ㄱ${dot}`).state, dot).toEqual({ base: '', sent: '가', held: `ㄱ${dot}` });
		}
	});

	it('holds one whole syllable written in conjoining letters, and no more', () => {
		expect(editField(EMPTY_FIELD, '한그').state).toEqual({ base: '', sent: '한', held: '그' });
	});
});

describe('[TC-PDTERM-227] what is not Hangul never waits', () => {
	it('sends Latin, digits, symbols, emoji and other scripts at once', () => {
		for (const text of ['a', '7', '?', '·', '👩\u200d💻', 'か', '好', 'é']) {
			expect(editField(EMPTY_FIELD, text), text).toMatchObject({ send: text, state: { held: '' } });
			expect(isHangul(text), text).toBe(false);
		}
		for (const text of ['', '.', ':', 'ㄱ', 'ㅏ', '가', '··']) expect(isHangulDot(text), text).toBe(false);
	});

	it('sends a finished syllable when anything else follows it', () => {
		expect(editField(EMPTY_FIELD, '가👍').send).toBe('가👍');
	});
});

describe('[TC-PDTERM-226] erasing', () => {
	it('sends nothing when the held character changes or goes', () => {
		const { steps, state } = type(['한', '한글', '한그', '한']);
		expect(steps.map(({ erase, send }) => [erase, send])).toEqual([[0, ''], [0, '한'], [0, ''], [0, '']]);
		expect(state).toEqual({ base: '', sent: '한', held: '' });
	});

	it('waits before it erases sent text, and erases only what the replacement changed', () => {
		const heard = { base: '', sent: '안녕하세', held: '요' };
		const gone = editField(heard, '안녕');
		expect(gone).toMatchObject({ waiting: true, erase: 0, send: '' });
		expect(gone.state).toEqual({ base: '', sent: '안녕하세', held: '' });
		expect(editField(gone.state, '안녕하십니까')).toMatchObject({ waiting: false, erase: 1, send: '십니', state: { sent: '안녕하십니', held: '까' } });
		// Nothing came in its place: now it is an erase.
		expect(releaseField(gone.state, '안녕')).toMatchObject({ erase: 2, send: '', state: { sent: '안녕', held: '' } });
	});

	it('counts characters, not halves of one', () => {
		// The two emoji begin with the same half, so a count of halves would keep a broken one.
		expect(releaseField({ base: '', sent: '가😀', held: '' }, '가')).toMatchObject({ erase: 1 });
		expect(editField({ base: '', sent: '가😀', held: '' }, '가😁')).toMatchObject({ erase: 1, send: '😁' });
	});

	it('never erases text it did not send', () => {
		const from = editField(adoptField('old '), 'old 가나').state;
		expect(from).toEqual({ base: 'old ', sent: '가', held: '나' });
		expect(releaseField(from, 'o')).toMatchObject({ erase: 1, state: { base: 'o', sent: '', held: '' } });
	});
});

describe('[TC-PDTERM-223] the space at the end of an iPhone field', () => {
	it('is the same text when it turns from U+00A0 into a space', () => {
		const { steps, shown, state } = type(['요\u00a0', '요 ㄱ', '요\u00a0', '요 가']);
		expect(shown + state.held).toBe('요 가');
		expect(steps.every((step) => step.erase === 0)).toBe(true);
	});
});

describe('[TC-PDTERM-225] releasing', () => {
	it('sends the held character once', () => {
		const first = releaseField({ base: '', sent: '한', held: '글' }, '한글');
		expect(first).toMatchObject({ send: '글', erase: 0, state: { sent: '한글', held: '' } });
		expect(releaseField(first.state, '한글')).toMatchObject({ send: '', erase: 0 });
	});
});
