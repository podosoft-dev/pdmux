/**
 * Clipboard text, made safe to paste into a terminal.
 *
 * The text comes from outside: a page, a chat, a file. A program that asked for bracketed paste
 * treats everything between `ESC [ 200 ~` and `ESC [ 201 ~` as text and runs none of it, so an end
 * marker inside the text would end the paste early and the rest would be typed, and run. Without
 * that mode an escape or a Ctrl+C in the text is a key press nobody made.
 *
 * So every control character goes but the tab and the line ends. The markers go whole, or their
 * visible part would be left in the text; what makes it safe is that no ESC survives at all, so
 * no marker can come together out of the pieces around one that was taken out.
 */
const NOT_TEXT = /\u001b\[20[01]~|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function pasteText(text: string): string {
	return text.replace(NOT_TEXT, '');
}
