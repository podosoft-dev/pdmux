/**
 * Which keystrokes a terminal must answer itself.
 *
 * WHY THIS EXISTS: copying a selection out of a web terminal is usually left to the
 * browser's own copy handling. That is unreliable in exactly the situation a
 * dashboard creates — the keystroke can land on the surrounding page rather than
 * the terminal, and the copy quietly does nothing. It was measured on the tool this
 * product generalises: `Ctrl+Insert` copied, `Cmd+C` and `Ctrl+Shift+C` did not, and
 * the user reported "copy stopped working" without any code having changed.
 *
 * So the terminal claims the copy shortcuts. Two rules keep that from breaking
 * anything else:
 *   - a shortcut is only claimed when text is actually selected;
 *   - **Ctrl+C is never claimed.** It interrupts the foreground process, and a
 *     terminal that copies instead of interrupting is a broken terminal.
 *
 * Framework-free and pure so it can be tested without a browser.
 */

/** A keyboard event, narrowed to the fields this decision needs. */
export interface TerminalKeyEvent {
	type?: string;
	key?: string;
	code?: string;
	keyCode?: number;
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
}

export type TerminalKeyAction = 'copy' | 'newline' | 'pass';

/**
 * The copy shortcuts. `Cmd+C` on macOS, and the two combinations terminals
 * conventionally use elsewhere.
 */
export function isCopyCombo(event: TerminalKeyEvent): boolean {
	if (event.altKey) return false; // Alt combinations belong to the shell
	if ((event.key === 'Insert' || event.code === 'Insert') && event.ctrlKey && !event.metaKey) return true;
	const isC = event.key === 'c' || event.key === 'C' || event.code === 'KeyC';
	if (!isC) return false;
	if (event.metaKey && !event.ctrlKey) return true;
	if (event.ctrlKey && event.shiftKey) return true;
	return false;
}

/**
 * `Shift+Enter` is a newline, not a submit.
 *
 * A terminal cannot encode it differently from Enter (both are a bare CR on the
 * wire) unless the client maps it, so agent prompts read a plain Enter as "send".
 */
export function isNewlineCombo(event: TerminalKeyEvent): boolean {
	const enter = event.key === 'Enter' || event.code === 'Enter' || event.keyCode === 13;
	if (!enter || !event.shiftKey) return false;
	return !(event.ctrlKey || event.altKey || event.metaKey);
}

/** What the terminal should do with a key event. Everything unclaimed is `pass`. */
export function terminalKeyAction(event: TerminalKeyEvent | null | undefined): TerminalKeyAction {
	if (!event || (event.type && event.type !== 'keydown')) return 'pass';
	if (isNewlineCombo(event)) return 'newline';
	return isCopyCombo(event) ? 'copy' : 'pass';
}

/** The byte a newline is sent as — the same one Ctrl+J produces. */
export const TERMINAL_NEWLINE = '\n';

/* ---------------------------------------------------------------------------
 * The soft-keyboard helper row
 *
 * A phone keyboard has no Esc, no Tab, no Ctrl and no arrows — the four things a shell
 * or a coding agent needs most. The bar that supplies them sends BYTES rather than
 * synthetic keyboard events: a synthetic event would have to be encoded by the
 * terminal, and iOS does not reliably deliver `keydown` for soft keys at all (they
 * arrive through the textarea's input path). Bytes are what the far end reads anyway.
 * ------------------------------------------------------------------------- */

export type HelperKeyId =
	| 'esc'
	| 'tab'
	| 'ctrl'
	| 'up'
	| 'down'
	| 'left'
	| 'right'
	| 'enter'
	// Everything below is reached by turning the row's page: a phone has room for about
	// seven keys at a time and a terminal needs far more.
	| 'shiftTab'
	| 'home'
	| 'end'
	| 'pageUp'
	| 'pageDown'
	| 'delete'
	| 'backspace'
	| 'f1'
	| 'f2'
	| 'f3'
	| 'f4'
	| 'f5'
	| 'f6'
	| 'f7'
	| 'f8'
	| 'f9'
	| 'f10'
	| 'f11'
	| 'f12'
	| 'ctrlA'
	| 'ctrlC'
	| 'ctrlD'
	| 'ctrlE'
	| 'ctrlK'
	| 'ctrlL'
	| 'ctrlR'
	| 'ctrlU'
	| 'ctrlW'
	| 'ctrlZ'
	// The three characters a coding CLI's commands and paths need and a phone keyboard
	// buries two layers down. Literal characters, not chords.
	| 'slash'
	| 'pipe'
	| 'tilde'
	// Not a key of any keyboard: the clipboard's text, which the caller reads and sends.
	| 'paste';

/**
 * The keys the helper row shows first, in display order: what a coding CLI's questions
 * need without turning a page — interrupt, mode switch, the four arrows, answer.
 *
 * ⚠ SEVEN, NOT FIVE. At 320px seven keys plus the page button come out at about 35px
 * each, which is as narrow as the row goes; on a wider screen the row shows more pages
 * side by side instead of making these wider (see `TerminalKeyBar`).
 */
export const HELPER_KEYS: readonly HelperKeyId[] = ['esc', 'shiftTab', 'left', 'down', 'up', 'right', 'enter'];

/**
 * One page of the helper row.
 *
 * ⚠ A SET IS THE ROW ITSELF, NOT A PANEL. The row shows whole sets side by side as far as
 * the screen is wide, and turns to the next screenful in place — nothing is ever drawn
 * over the terminal.
 */
export interface HelperKeySet {
	/** i18n key suffix under `pdmux.keys.set.*`. */
	id: string;
	keys: readonly HelperKeyId[];
}

/**
 * Every key a phone can reach, as the pages the row shows.
 *
 * THE HISTORY, BECAUSE IT IS THE ARGUMENT. These keys lived in a POPOVER that covered the
 * terminal, then in four pages of five that the row cycled through. The four pages cost
 * Shift+Tab two taps, Ctrl+C four, and left Enter on the second page, so a coding CLI's
 * yes/no question could not be answered without opening the phone's keyboard. The pages
 * are now three of SEVEN, ordered by how often a CLI asks for them:
 *
 *   - `main`: esc, Shift+Tab, the arrows, Enter — what every question needs.
 *   - `control`: paste, tab, the Ctrl chords.
 *   - `move`: home, end, page up and down, and the three characters (`/`, `|`, `~`) that a
 *     phone keyboard buries.
 *
 * ⚠ SEVEN IS THE CEILING FOR A SET, and it is measured, not chosen: seven keys and the page
 * button are eight cells, which is 35px each at the narrowest supported width (320px). An
 * eighth key in a set narrows every cell, the arrows included.
 *
 * WHAT IS NOT HERE: Backspace (the phone's keyboard has it), the forward delete (the arrows and
 * Backspace do its work, and its cell went to Paste, which a phone offers nowhere else over a
 * terminal), `ctrlA`/`ctrlE`/`ctrlK`/`ctrlU`/`ctrlW` and F1–F12.
 * Their bytes stay in `PLAIN` below — that table is xterm's own encoding
 * (the SS3/CSI split, the gaps at 16, 22 and 25) rather than a guess, it is pinned by its own
 * tests, and `pressHelperKey` is a public entry point a consumer can still call. What this
 * table decides is what a THUMB reaches.
 */
export const HELPER_KEY_SETS: readonly HelperKeySet[] = [
	{ id: 'main', keys: HELPER_KEYS },
	{ id: 'control', keys: ['paste', 'tab', 'ctrlC', 'ctrlD', 'ctrlR', 'ctrlL', 'ctrlZ'] },
	{ id: 'move', keys: ['home', 'end', 'pageUp', 'pageDown', 'slash', 'pipe', 'tilde'] },
];

/**
 * The keys that repeat while a finger holds them, as a keyboard's do: the arrows, the two
 * page keys, and the forward delete for a caller whose own pages offer it.
 * Every other key — Enter, Esc, a Ctrl chord — is one
 * press however long it is held, because a repeated Enter answers a question twice.
 */
export const HELPER_REPEAT_KEYS: ReadonlySet<HelperKeyId> = new Set<HelperKeyId>([
	'up',
	'down',
	'left',
	'right',
	'delete',
	'pageUp',
	'pageDown',
]);

/**
 * The keys that act when the finger is LIFTED on them, not when it lands.
 *
 * ⚠ THIS IS THE BROWSER'S RULE, NOT A TASTE. For a touch, a browser counts `pointerup` as
 * something a person did and `pointerdown` as nothing yet, and it hands out the clipboard only
 * to a person. Read on landing, every paste would be refused.
 */
export const HELPER_LIFT_KEYS: ReadonlySet<HelperKeyId> = new Set<HelperKeyId>(['paste']);

/** Held-key timing: the first repeat after `HELPER_REPEAT_DELAY_MS`, then every `HELPER_REPEAT_INTERVAL_MS`. */
export const HELPER_REPEAT_DELAY_MS = 400;
export const HELPER_REPEAT_INTERVAL_MS = 100;

/**
 * Normal cursor mode (`ESC [ A`), not application mode (`ESC O A`).
 *
 * A sender that bypasses the terminal's encoder cannot know whether the far end has
 * DECCKM set, and readline, vim and tmux all accept the normal form — while the
 * application form is misread by a plain shell.
 */
const PLAIN: Record<Exclude<HelperKeyId, 'ctrl' | 'paste'>, string> = {
	esc: '\u001b',
	tab: '\t',
	enter: '\r',
	up: '\u001b[A',
	down: '\u001b[B',
	right: '\u001b[C',
	left: '\u001b[D',

	/*
	 * Shift+Tab — `CSI Z`, "cursor backward tabulation".
	 *
	 * There is no shift modifier in this model and there should not be one: a latch a finger
	 * cannot see the state of is how the ctrl latch went wrong. Shift+Tab is not a modifier
	 * applied to Tab on the wire anyway — it is its own sequence — so it is its own key here.
	 * It is also the key this panel was asked for: coding agents cycle their modes with it
	 * and no phone keyboard can produce it.
	 */
	shiftTab: '\u001b[Z',

	// `CSI H` / `CSI F` rather than the `CSI 1~` / `CSI 4~` form: this is what xterm sends by
	// default and what readline, vim and tmux all accept.
	home: '\u001b[H',
	end: '\u001b[F',
	pageUp: '\u001b[5~',
	pageDown: '\u001b[6~',
	delete: '\u001b[3~',
	// DEL (0x7f), not BS (0x08) — every Unix terminal has meant DEL by Backspace since
	// termios, and sending BS makes readline delete forward instead.
	backspace: '\u007f',

	// F1–F4 are SS3-encoded and F5 up are CSI-encoded, with the famous gaps at 16, 22 and 25.
	// This is xterm's table, not a guess.
	f1: '\u001bOP',
	f2: '\u001bOQ',
	f3: '\u001bOR',
	f4: '\u001bOS',
	f5: '\u001b[15~',
	f6: '\u001b[17~',
	f7: '\u001b[18~',
	f8: '\u001b[19~',
	f9: '\u001b[20~',
	f10: '\u001b[21~',
	f11: '\u001b[23~',
	f12: '\u001b[24~',

	/*
	 * The ctrl chords, as the single control byte each one IS.
	 *
	 * Sent whole rather than by arming the latch and hoping a letter follows: the panel is a
	 * list of complete actions, and a "Ctrl+C" that only half-happens when the next tap goes
	 * astray is worse than no button at all. `ctrlChord()` below still serves the typed path,
	 * where the character genuinely does arrive separately.
	 */
	ctrlA: '\u0001',
	ctrlC: '\u0003',
	ctrlD: '\u0004',
	ctrlE: '\u0005',
	ctrlK: '\u000b',
	ctrlL: '\u000c',
	ctrlR: '\u0012',
	ctrlU: '\u0015',
	ctrlW: '\u0017',
	ctrlZ: '\u001a',

	// Literal characters. They are keys here only because a phone keyboard buries them.
	slash: '/',
	pipe: '|',
	tilde: '~',
};

/** Ctrl+arrow, the modifier form every modern terminal understands. */
const CTRL_ARROW: Record<'up' | 'down' | 'left' | 'right', string> = {
	up: '\u001b[1;5A',
	down: '\u001b[1;5B',
	right: '\u001b[1;5C',
	left: '\u001b[1;5D',
};

/** Whether the Ctrl key is currently latched. */
export interface HelperState {
	ctrl: boolean;
}

/** What one press produces, and the state that follows it. */
export interface HelperPress {
	data: string;
	state: HelperState;
}

/**
 * One press of the helper row.
 *
 * `ctrl` LATCHES rather than being held: a finger cannot hold one key while pressing
 * another. The latch is spent by the next key, so `Ctrl` then `C` is Ctrl+C, and a second
 * press of `Ctrl` cancels it — otherwise a mis-tap silently arms the next character.
 */
export function pressHelperKey(state: HelperState, id: HelperKeyId): HelperPress {
	const ctrl = state?.ctrl === true;
	if (id === 'ctrl') return { data: '', state: { ctrl: !ctrl } };
	// No bytes of its own: the caller reads the clipboard. The latch is spent, as by any other key.
	if (id === 'paste') return { data: '', state: { ctrl: false } };
	if (ctrl && (id === 'up' || id === 'down' || id === 'left' || id === 'right')) {
		return { data: CTRL_ARROW[id], state: { ctrl: false } };
	}
	if (ctrl && id === 'esc') return { data: PLAIN.esc, state: { ctrl: false } };
	if (ctrl && id === 'enter') return { data: '\n', state: { ctrl: false } }; // Ctrl+Enter = LF
	if (ctrl && id === 'tab') return { data: PLAIN.tab, state: { ctrl: false } };
	return { data: PLAIN[id], state: { ctrl } };
}

/**
 * The control byte a latched Ctrl makes with the next typed character.
 *
 * WHY AT THE DATA LEVEL: a Ctrl latch is worth nothing unless the character after it can
 * come from the SOFT keyboard, and those keys do not arrive as `keydown` on iOS. They do
 * all reach the terminal's data callback, so that is where the latch is spent.
 *
 * `null` for anything that is not exactly one chordable character — a paste, an escape
 * sequence, an emoji. The latch is spent either way; inventing a byte for a paste would
 * corrupt it.
 */
export function ctrlChord(data: string): string | null {
	if (typeof data !== 'string' || [...data].length !== 1) return null;
	const code = data.codePointAt(0) ?? 0;
	// a-z / A-Z -> 0x01..0x1a
	if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code - 0x60);
	if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code - 0x40);
	// The printable chords: @[\]^_ -> 0x00..0x1f, ? -> DEL, space -> NUL
	if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
	if (data === '?') return '\u007f';
	if (data === ' ') return '\u0000';
	return null;
}
