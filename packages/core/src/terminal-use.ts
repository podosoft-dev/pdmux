/**
 * Whether what a terminal sends to its host is something a person did in it.
 *
 * WHY THIS EXISTS: a terminal also talks by itself. It answers a program that asks for its
 * device attributes, colours or cursor, it reports a pointer that only passes over, and it
 * reports the focus. A host decides when that happens, so a rule of the kind "only for a
 * screen somebody is using" that counted it would let the host say who is using the screen.
 *
 * ⚠ THE AGENT ASKS THE SAME QUESTION (`Typing` and `pointerUse` in `agent/internal/session`).
 * A form added there belongs here, and the other way round.
 *
 * Framework-free and pure so it can be tested without a browser.
 */

const SGR_MOUSE = /\u001b\[<([0-9]+);[0-9]+;[0-9]+[Mm]/g;
/** The older mouse report: three characters after the prefix, the first one the button plus 32. */
const LEGACY_MOUSE = /^\u001b\[M([^])[^][^]$/u;
/**
 * All a terminal can send without a person: a mouse report (its button is read first), the focus, and
 * one answer to a program's query: device attributes, status and cursor position, modes, keyboard
 * flags, window reports, and the OSC and DCS replies. No key encodes as one of these, except F3
 * with Shift, Ctrl or Alt, whose bytes are those of a cursor report; that press does not count.
 */
const BY_ITSELF =
	/\u001b\[(?:<[0-9]+;[0-9]+;[0-9]+[Mm]|[IO]|[?>][0-9;]*c|\??[0-9]+;[0-9]+(?:;[0-9]+)?R|[0-9]n|\??[0-9]+;[0-9]+\$y|\?[0-9]+u|[0-9;]*t)|\u001b\][0-9]+;[^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001bP[^\u001b]*\u001b\\/g;

/**
 * Reads the button number of a mouse report. Bit 64 is the wheel, bit 32 is motion, and motion
 * with both low bits set holds no button. Shift, Alt and Ctrl add 4, 8 and 16, so a number is
 * never compared whole.
 */
function buttonUse(button: number): boolean {
	const passing = (button & 32) !== 0 && (button & 3) === 3;
	return (button & 64) === 0 && !passing;
}

/** `isTerminalUse` for a mouse report that travels as numbers: true for a button, not for the wheel or a passing pointer. */
export function isMouseUse(button: number): boolean {
	return buttonUse(button);
}

/**
 * True for a key, a paste, and a mouse button pressed, dragged or released. False for the wheel,
 * a pointer that only passes over, the focus, and everything the terminal answers by itself.
 */
export function isTerminalUse(data: string, source?: 'wheel'): boolean {
	if (source === 'wheel' || data === '') return false;
	if (!data.startsWith('\u001b')) return true;
	const legacy = LEGACY_MOUSE.exec(data);
	if (legacy) return buttonUse((legacy[1]?.codePointAt(0) ?? 0) - 32);
	// Several reports may arrive as one: a press among them is a press.
	for (const report of data.matchAll(SGR_MOUSE)) {
		if (buttonUse(Number(report[1]))) return true;
	}
	return data.replace(BY_ITSELF, '') !== '';
}
