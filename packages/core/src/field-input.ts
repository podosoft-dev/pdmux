/**
 * Typing Hangul into a terminal through a field that never says it is composing.
 *
 * A terminal takes keys through a hidden text field. Most engines announce composition
 * (`compositionstart` … `compositionend`), and the finished text is sent once. The iPhone
 * keyboard announces nothing: it edits the field instead, deleting the syllable it is
 * building and inserting the next form of it (recorded on iOS 27.2.1, `docs/IME_INPUT.md`).
 * The field's value is right after every key, so the field is read rather than the keys.
 *
 * What is decided here: the last character is HELD back while the next key can still
 * rewrite it, and everything before it is sent. A held character is never erased from the
 * terminal, because it was never sent.
 *
 * Three parts make up the field's value, always in this order:
 *
 *   base  text this code cannot answer for (it was there before, or something else put it
 *         there). It is never erased from the terminal.
 *   sent  text the terminal was sent.
 *   held  text the terminal has not been sent.
 *
 * Pure, with no DOM and no timer. `@pdmux/ui` owns both.
 */

export interface FieldInput {
	readonly base: string;
	readonly sent: string;
	readonly held: string;
}

/** What one edit of the field asks for: erase first, then send. */
export interface FieldStep {
	state: FieldInput;
	/** The characters to erase from the terminal, counted in code points. */
	erase: number;
	send: string;
	/** What the edit put in the field, whoever sends it. */
	inserted: string;
	/**
	 * The edit took away text that was already sent and put nothing in its place yet. A phone
	 * replaces text in two edits, so the erase waits for the second one: `releaseField` when it
	 * does not come. Nothing is erased or sent by this step.
	 */
	waiting: boolean;
}

export const EMPTY_FIELD: FieldInput = { base: '', sent: '', held: '' };

/** Syllables, and letters: alone (compatibility, half-width) or conjoining. */
const HANGUL = /[\u1100-\u11ff\u3131-\u318e\ua960-\ua97c\uac00-\ud7a3\ud7b0-\ud7fb\uffa0-\uffdc]/;
/**
 * The one character at the end that the next key can rewrite: conjoining letters as one syllable
 * (initial, vowel, final), or a whole syllable or lone letter.
 *
 * The last class is the dots a ten-key Korean keyboard builds its vowels from, which join the letter
 * in front of them. Keyboards disagree on the code point and some use ordinary punctuation, so a dot
 * counts only right after Hangul.
 */
const OPEN =
	/(?:[\u1100-\u115f\ua960-\ua97c]+[\u1160-\u11a7\ud7b0-\ud7c6]*[\u11a8-\u11ff\ud7cb-\ud7fb]*|[\u1160-\u11a7\ud7b0-\ud7c6]+[\u11a8-\u11ff\ud7cb-\ud7fb]*|[\u11a8-\u11ff\ud7cb-\ud7fb]+|[\u3131-\u318e\uac00-\ud7a3\uffa0-\uffdc])[\u318d\u119e\u11a2·•‥﹕]*$/;
/** No open character is longer than this, so a long dictated text is not searched from its start. */
const OPEN_MAX = 16;

export function isHangul(text: string): boolean {
	return HANGUL.test(text);
}

/**
 * The field's value as text.
 *
 * ⚠ A SPACE AT THE END OF THE FIELD READS BACK AS U+00A0 ON AN IPHONE and turns into an
 * ordinary space when the next character arrives. Compared as they are, the two look like an
 * edit of text that was already sent, and the terminal would be told to erase it.
 */
export function fieldText(value: string): string {
	return value.replaceAll('\u00a0', ' ');
}

/** Start over from what the field holds now: all of it is text this code cannot answer for. */
export function adoptField(value: string): FieldInput {
	return { base: fieldText(value), sent: '', held: '' };
}

function heldPart(text: string): string {
	return OPEN.exec(text.slice(-OPEN_MAX))?.[0] ?? '';
}

/**
 * One of the dots a ten-key keyboard builds its vowels from: a character that joins the Hangul in
 * front of it, where a letter begins a new one. `OPEN` is the only list of them. Ordinary text
 * unless Hangul is being written in front of it.
 */
export function isHangulDot(text: string): boolean {
	return heldPart(`\u3131${text}`).length === 2;
}

/** The common beginning of two texts, never ending between the halves of a surrogate pair. */
function shared(a: string, b: string): number {
	const most = Math.min(a.length, b.length);
	let at = 0;
	while (at < most && a[at] === b[at]) at += 1;
	const last = at > 0 ? b.charCodeAt(at - 1) : 0;
	return last >= 0xd800 && last <= 0xdbff ? at - 1 : at;
}

function step(state: FieldInput, value: string, held: (rest: string) => string): FieldStep {
	const text = fieldText(value);
	const known = state.base + state.sent;
	const keep = shared(known, text);
	const base = state.base.slice(0, keep);
	const kept = known.slice(base.length, keep);
	const inserted = text.slice(keep);
	const open = held(inserted);
	const send = inserted.slice(0, inserted.length - open.length);
	const erase = [...known.slice(Math.max(keep, state.base.length))].length;
	return { state: { base, sent: kept + send, held: open }, erase, send, inserted, waiting: false };
}

/** The field was edited and now reads `value`. */
export function editField(state: FieldInput, value: string): FieldStep {
	const next = step(state, value, heldPart);
	if (next.erase === 0 || next.inserted !== '') return next;
	return { state: { ...state, held: '' }, erase: 0, send: '', inserted: '', waiting: true };
}

/**
 * Nothing in the field may wait any longer: other input is about to go out, the person left,
 * or the second half of a replacement did not come. `value` is the field as last read.
 */
export function releaseField(state: FieldInput, value: string): FieldStep {
	return step(state, value, () => '');
}
