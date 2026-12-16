/**
 * Hangul typed straight into the terminal on a keyboard that does not announce composition.
 *
 * WHAT WENT WRONG, recorded on an iPhone (iOS 27.2.1, Korean two-set keyboard, xterm 5.5.0): the
 * phone composes correctly in xterm's hidden field, but every letter also arrives as a `keypress`,
 * and xterm's `_keyPress` sends what a keypress carries. So a syllable reached the shell as its
 * separate letters while the field held the finished text all along. No composition event fires and
 * `isComposing` is always false, so nothing tells xterm that the letters were not meant for it.
 *
 * SO THE FIELD IS READ, NOT THE KEYS. A Hangul keypress never reaches xterm. After each edit of the
 * field, `@pdmux/core`'s `editField` says what to send, and holds the last character back while the
 * next key can still rewrite it. The held character is drawn at the cursor until it is sent.
 *
 * ⚠ ONLY WHAT IS HANGUL, OR FOLLOWS IT IN THE FIELD, IS TAKEN. Everything else goes through xterm as
 * before, including every engine that announces composition (desktop browsers, Android, Japanese and
 * Chinese keyboards).
 *
 * THE RULE THAT KEEPS THIS RIGHT: once text was sent from the field, the field holds exactly the tail
 * of what the terminal was sent plus what is held. Input that goes to the terminal by another way
 * therefore releases the held character first and then empties the field.
 *
 * The pure functions come in as arguments: the adapter loads `@pdmux/core` on demand.
 */
import type { Terminal } from '@xterm/xterm';
import type { adoptField, editField, EMPTY_FIELD, FieldInput, FieldStep, fieldText, isHangul, isHangulDot, releaseField } from '@pdmux/core';

export interface FieldInputRules {
	EMPTY_FIELD: typeof EMPTY_FIELD;
	adoptField: typeof adoptField;
	editField: typeof editField;
	releaseField: typeof releaseField;
	fieldText: typeof fieldText;
	isHangul: typeof isHangul;
	isHangulDot: typeof isHangulDot;
}

/**
 * What becomes of input now.
 *
 *   open       it is sent.
 *   returning  it is sent, but the way to the terminal is not back yet. Only what was kept waits for it.
 *   lost       it is refused, and the terminal is expected back.
 *   ended      there is no terminal any more.
 */
export type TerminalInputState = 'open' | 'returning' | 'lost' | 'ended';

export interface FieldInputControl {
	/**
	 * Send what is held, then forget the field. Called before anything else is sent to the
	 * terminal, so the character a person sees at the cursor always goes out ahead of it.
	 */
	release(): void;
	/**
	 * A character held when the connection is `lost` was typed while there was one, so it is kept and
	 * drawn, and goes out first once input is `open` again. What is typed meanwhile goes straight to
	 * the pane, which refuses it. A terminal that `ended` keeps nothing and is sent nothing.
	 */
	setInput(next: TerminalInputState): void;
	/** True for data xterm sent on its own for an edit that was already sent from here. */
	repeats(data: string): boolean;
	dispose(): void;
}

const DELETE = '\u007f';
/**
 * How long text taken out of the field waits for its replacement. A phone replaces text with two
 * edits, a delete and then an insert, which arrive in one burst. Without the wait the terminal
 * would get an erase and then most of the same text again.
 */
export const REPLACE_WAIT_MS = 60;
/**
 * Edits that nobody typed here: a paste (xterm sends it from the `paste` event), a drop, and the
 * commit of an announced composition, which some engines report after `compositionend`.
 */
const NOT_TYPED = /^(?:insertFrom(?:Paste|PasteAsQuotation|Drop|Yank|Composition)|insertCompositionText|deleteCompositionText|deleteByDrag)$/;
/** Undo and redo: typing while the field's text is ours to follow, and nothing otherwise. */
const HISTORY = /^history/;

const chord = (event: KeyboardEvent): boolean => event.ctrlKey || event.altKey || event.metaKey;

/** What xterm will send for a keydown 229: it compares the field before and just after the key. */
function fieldChange(before: string, after: string): string {
	if (after.length > before.length) return after.replace(before, '');
	if (after.length < before.length) return DELETE;
	return after === before ? '' : after;
}

export function installFieldInput(term: Terminal, host: HTMLElement, rules: FieldInputRules, composing: () => boolean): FieldInputControl {
	const field = term.textarea;
	const off: (() => void)[] = [];
	if (!field) return { release: () => undefined, setInput: () => undefined, repeats: () => false, dispose: () => undefined };

	let state: FieldInput = rules.EMPTY_FIELD;
	/** The field as this code last saw it. Anything else in it was put there by somebody else. */
	let seen = '';
	/** A character xterm just sent from a `keypress`, which the browser is about to insert as well. */
	let echo = '';
	let input: TerminalInputState = 'open';
	/** What was held when the connection was lost. No longer in the field, so nothing can change it. */
	let parked = '';
	let waiting: ReturnType<typeof setTimeout> | null = null;

	/** Once, and ahead of everything else that is sent. */
	const unpark = (): void => {
		if (!parked || input === 'lost') return;
		const text = parked;
		parked = '';
		term.input(text, true);
		draw();
	};
	const send = (data: string): void => {
		if (!data) return;
		unpark();
		// Through xterm, so typed text does what typing does: it scrolls to the bottom and ends a selection.
		term.input(data, true);
	};
	const stopWaiting = (): void => {
		if (waiting !== null) clearTimeout(waiting);
		waiting = null;
	};
	/** Erases one by one, as a keyboard sends them, never in one chunk with the text that follows. */
	const apply = (step: FieldStep): void => {
		stopWaiting();
		state = step.state;
		for (let count = 0; count < step.erase; count += 1) send(DELETE);
		send(step.send);
		draw();
	};
	/** Is there text in the field that came through here? Without it the field is none of our business. */
	const following = (from: FieldInput = state): boolean => from.sent !== '' || from.held !== '';
	const settle = (): void => {
		unpark();
		if (following()) apply(rules.releaseField(state, seen));
	};
	const empty = (): void => {
		stopWaiting();
		state = rules.EMPTY_FIELD;
		echo = '';
		seen = '';
		field.value = '';
		draw();
	};
	const release = (): void => {
		if (!following()) return;
		settle();
		empty();
	};
	/** The same when something else is about to be sent: what was kept goes out ahead of that too. */
	const giveWay = (): void => {
		unpark();
		release();
	};
	/**
	 * The field changed with no edit of ours: xterm emptied it, or put a selection into it. What is
	 * held is no longer in the field, so it goes out now rather than never.
	 */
	const adopt = (): void => {
		const now = rules.fieldText(field.value);
		if (now === seen) return;
		settle();
		state = rules.adoptField(now);
		seen = now;
	};

	// --- the held character, drawn at the cursor -------------------------------
	let mark: HTMLElement | null = null;
	function draw(): void {
		const unsent = parked + state.held;
		const screen = unsent ? term.element?.querySelector<HTMLElement>('.xterm-screen') : null;
		if (!screen || !term.cols || !term.rows) {
			mark?.remove();
			mark = null;
			return;
		}
		if (!mark) {
			mark = document.createElement('span');
			mark.className = 'pdmux-unsent';
			// The field itself holds the same text, and that is what a screen reader reads.
			mark.setAttribute('aria-hidden', 'true');
		}
		if (mark.parentElement !== screen) screen.append(mark);
		const buffer = term.buffer.active;
		const cell = { width: screen.clientWidth / term.cols, height: screen.clientHeight / term.rows };
		const wide = Math.min(term.cols, [...unsent].length * 2);
		let row = buffer.baseY + buffer.cursorY - buffer.viewportY;
		let column = buffer.cursorX;
		// A wide character with no room left starts the next row, as the terminal will draw it.
		if (column + wide > term.cols) {
			if (row + 1 < term.rows) [row, column] = [row + 1, 0];
			else column = term.cols - wide;
		}
		mark.textContent = unsent;
		mark.hidden = row < 0 || row >= term.rows;
		const { fontFamily, fontSize, theme } = term.options;
		Object.assign(mark.style, {
			left: `${column * cell.width}px`,
			top: `${row * cell.height}px`,
			width: `${wide * cell.width}px`,
			height: `${cell.height}px`,
			lineHeight: `${cell.height}px`,
			fontFamily: fontFamily ?? '',
			fontSize: fontSize ? `${fontSize}px` : '',
			color: theme?.foreground ?? '',
			backgroundColor: theme?.background ?? '',
		});
	}
	const follow = (): void => {
		if (parked || state.held) draw();
	};
	const watched = [term.onCursorMove(follow), term.onRender(follow), term.onResize(follow)];
	off.push(() => watched.forEach((watch) => watch.dispose()));

	// --- keys ------------------------------------------------------------------
	const listen = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void): void => {
		// Capture on the host: an ancestor's capture listener runs before xterm's own on the field.
		host.addEventListener(type, handler, true);
		off.push(() => host.removeEventListener(type, handler, true));
	};
	/** An engine is composing by its own events, or finished in this very turn: xterm handles it. */
	let composed = false;
	/** Does the key carry a letter or a dot that `input` brings again, as part of its syllable? */
	const inSyllable = (event: KeyboardEvent): boolean => {
		const letter = event.key.length === 1 ? event.key : String.fromCharCode(event.charCode);
		return !chord(event) && (rules.isHangul(letter) || (state.held !== '' && rules.isHangulDot(letter)));
	};
	const announced = (event: { isComposing?: boolean }): boolean => event.isComposing === true || composed || composing();

	/** The last keydown 229, for which xterm reads the field by itself once the key is done. */
	let unnamed: { claimed: boolean } | null = null;
	let repeat: string | null = null;
	const watchUnnamed = (): void => {
		const before = field.value;
		const key = { claimed: false };
		unnamed = key;
		// This timer runs just before xterm's, which was set for the same key after it.
		setTimeout(() => {
			if (!key.claimed) return;
			repeat = fieldChange(before, field.value);
			setTimeout(() => (repeat = null), 0);
		}, 0);
	};

	listen('keydown', (event) => {
		unnamed = null;
		if (announced(event)) return;
		// The character xterm sent never reached the field, so the field is no longer the tail.
		if (echo) empty();
		adopt();
		if (state.held && event.key === 'Backspace' && !chord(event)) {
			// The held character is the field's to change: xterm would cancel the key and erase a
			// character that the terminal does have.
			event.stopPropagation();
			return;
		}
		if (event.keyCode === 229) watchUnnamed();
		// xterm sends the letter from here when the key has a code of its own (a hardware keyboard).
		else if (event.keyCode && inSyllable(event)) event.stopPropagation();
	});
	listen('keypress', (event) => {
		if (!announced(event) && inSyllable(event)) event.stopPropagation();
	});
	/**
	 * xterm is about to send a key. That is the whole list of keys that cannot be part of a syllable:
	 * a key it does not understand (an unnamed one, Shift alone) sends nothing and ends nothing here.
	 */
	const keys = term.onKey(({ key, domEvent }) => {
		settle();
		if (!following()) return;
		if (domEvent.type === 'keypress') echo = rules.fieldText(key);
		else empty();
	});
	off.push(() => keys.dispose());

	listen('beforeinput', (event) => {
		if (!announced(event)) adopt();
	});
	listen('input', (event) => {
		const edit = event as InputEvent;
		if (announced(edit)) return;
		const from = echo ? { ...state, sent: state.sent + echo } : state;
		echo = '';
		const type = edit.inputType ?? '';
		const value = field.value;
		const step = NOT_TYPED.test(type) ? null : rules.editField(from, value);
		const same = step !== null && !step.waiting && step.erase === 0 && step.inserted === '' && from.held === '';
		if (step && following(from) && same) {
			// The character xterm sent from its keypress is in the field too now: still in step.
			state = from;
			seen = rules.fieldText(value);
			return;
		}
		if (!step || !(following(from) || (rules.isHangul(step.inserted) && !HISTORY.test(type)))) {
			settle();
			state = rules.adoptField(value);
			seen = rules.fieldText(value);
			if (type.startsWith('insertFromPaste')) empty();
			return;
		}
		event.stopPropagation();
		if (unnamed) unnamed.claimed = true;
		seen = rules.fieldText(value);
		if (input === 'lost' || input === 'ended') {
			const text = step.inserted;
			empty();
			// The pane says no to it, where the person can see that. Nobody is left to ask at an ended one.
			if (input === 'lost') send(text);
			return;
		}
		if (step.waiting) {
			state = step.state;
			draw();
			stopWaiting();
			waiting = setTimeout(settle, REPLACE_WAIT_MS);
			return;
		}
		apply(step);
		// Typing shows the row it goes to, also before the first character is finished.
		if (state.held && term.buffer.active.viewportY !== term.buffer.active.baseY) term.scrollToBottom();
	});

	// --- everything else that ends a syllable ----------------------------------
	// Before xterm's own handlers, which send the paste and empty the field.
	listen('paste', giveWay);
	listen('blur', release);
	listen('compositionstart', () => {
		adopt();
		settle();
		// The field is left alone, an engine is composing in it; from here on it is not ours.
		state = rules.adoptField(field.value);
	});
	listen('compositionend', () => {
		composed = true;
		setTimeout(() => (composed = false), 0);
	});

	return {
		release: giveWay,
		setInput: (next) => {
			input = next;
			if (next === 'open') unpark();
			if (next === 'lost') parked += state.held;
			if (next === 'ended') parked = '';
			// With the field goes an erase that was still waiting for its replacement.
			if ((next === 'lost' || next === 'ended') && following()) empty();
			draw();
		},
		repeats: (data) => {
			if (repeat === null || data !== repeat) return false;
			repeat = null;
			return true;
		},
		dispose: () => {
			release();
			stopWaiting();
			for (const stop of off) stop();
			mark?.remove();
			mark = null;
		},
	};
}
