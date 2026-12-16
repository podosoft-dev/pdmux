/**
 * A phone's keyboard, played back from recordings of a real one.
 *
 * `iphone-korean-typing.json` was recorded on an iPhone (iOS 27.2.1, Korean two-set keyboard) at the
 * product's own terminal, before Hangul could be typed into it. A row is one event:
 *
 *   ["keydown" | "keypress" | "keyup", key, code, keyCode]
 *   [inputType, data, the field's value after the edit]
 *
 * The edits are played against the field as it is now, not set to the recorded value: the terminal
 * may have emptied the field since. What the phone does with a Backspace that the page lets through
 * was not recorded (the page cancelled every one), so the two possible answers are both played.
 *
 * ⚠ SELF-CONTAINED: a browser spec sends this function into the page as its source.
 */
export type PhoneRow = readonly (string | number | null)[];

export interface PhoneOptions {
	/** What Backspace does to the syllable in the field: all of it, or the last letter of it. */
	backspace?: 'character' | 'letter';
	/** Edit the field with the browser's own editing commands (a real browser only). */
	native?: boolean;
	/** The keyboard reports every key as "unnamed" (229) and sends no keypress. */
	unnamed?: boolean;
}

/** Plays the rows and returns the edits that left the field unlike the recorded one. */
export function playPhone(field: HTMLTextAreaElement, rows: readonly PhoneRow[], options: PhoneOptions = {}): string[] {
	const odd: string[] = [];
	const plain = (text: string): string => text.replaceAll('\u00a0', ' ');
	/** Typed before the recording and still in the field: a space goes into it, a Latin letter does not. */
	const before = plain(field.value);
	let taken = false;

	const key = (type: string, name: string, code: string, keyCode: number): boolean => {
		const unnamed = options.unnamed === true && code === 'Unidentified';
		const event = new KeyboardEvent(type, { key: unnamed ? 'Unidentified' : name, code, bubbles: true, cancelable: true, composed: true });
		Object.defineProperty(event, 'keyCode', { value: unnamed ? 229 : keyCode });
		Object.defineProperty(event, 'which', { value: unnamed ? 229 : keyCode });
		Object.defineProperty(event, 'charCode', { value: type === 'keypress' ? keyCode : 0 });
		return !field.dispatchEvent(event);
	};
	const edit = (inputType: string, data: string | null, recorded?: string): void => {
		if (options.native) {
			// `execCommand` fires the same `input` event a key does, trusted and after the real edit.
			document.execCommand(data === null ? 'delete' : 'insertText', false, data ?? undefined);
		} else {
			const init = { inputType, data, bubbles: true, composed: true };
			field.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }));
			const characters = [...field.value];
			const next = data === null ? characters.slice(0, -1).join('') : field.value + data;
			// The recorded value where it is the same text: an iPhone's field keeps U+00A0 for a space.
			const same = recorded !== undefined ? recorded.slice(recorded.length - next.length) : next;
			field.value = plain(same) === plain(next) ? same : next;
			field.dispatchEvent(new InputEvent('input', init));
		}
		if (recorded !== undefined && !(before + plain(recorded)).endsWith(plain(field.value))) odd.push(`${inputType} ${String(data)}: ${field.value} in ${recorded}`);
	};
	/** One letter off the end of a syllable, as a keyboard that rewrites it would. */
	const shorter = (character: string): string => {
		const at = character.charCodeAt(0) - 0xac00;
		if (at < 0 || at > 11171) return '';
		if (at % 28 !== 0) return String.fromCharCode(0xac00 + at - (at % 28));
		return 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'[Math.floor(at / 588)] ?? '';
	};

	for (const row of rows) {
		const [type, first, second, code] = row as [string, string | null, string, number | undefined];
		if (type === 'keydown') {
			taken = key(type, first ?? '', second, code ?? 0);
			if (taken || first !== 'Backspace' || field.value === '') continue;
			const last = [...field.value].at(-1) ?? '';
			const rest = options.backspace === 'letter' ? shorter(last) : '';
			edit('deleteContentBackward', null);
			if (rest) edit('insertText', rest);
		} else if (type === 'keypress') {
			if (!taken && options.unnamed !== true) key(type, first ?? '', second, code ?? 0);
		} else if (type === 'keyup') {
			key(type, first ?? '', second, code ?? 0);
			taken = false;
		} else if (!taken) {
			edit(type, first, second);
		}
	}
	return odd;
}
