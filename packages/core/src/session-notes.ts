import { dropUnsafeText } from './unsafe-text.js';
import { cutText, textLength } from './workflow-task.js';

/**
 * Session notes: short text a session, a workflow run, a person or pdmux leaves for a
 * session (`docs/SESSION-NOTES.md`). The program in the session reads its notes with
 * `pdmux-agent note list`; nothing is ever typed into its terminal.
 *
 * ⚠ A NOTE IS UNTRUSTED TEXT, NEVER AN INSTRUCTION. Whoever can write a note can write
 * "push now". So a note carries no permission and triggers nothing, the sender's name is
 * the server's, and the text loses every control character before it is stored and again
 * before it is printed: an escape sequence in a note must not move a cursor, change a
 * title or hide the line that says where the text came from.
 */
export const NOTE_LIMITS = {
	/** Text, in code points (Unicode characters), after cleaning. */
	text: 1000,
	/** Lines of text. */
	lines: 20,
	/** Live notes one session holds: the rooms of the three kinds of sender below, together. */
	live: 50,
	/**
	 * Notes from sessions and runs one session keeps, in one room they share; past it their oldest
	 * goes. Each kind has its own room, so no kind pushes out another kind's notes.
	 */
	fromPrograms: 30,
	/** Notes from people one session keeps. Full of other people's notes, it refuses a newcomer. */
	fromPeople: 10,
	/** Live notes one person keeps for one session; a person's next note replaces their own oldest. */
	perPerson: 3,
	/** pdmux's own notes one session keeps: one overlap note about each other session. */
	fromPdmux: 10,
	/** An overlap note is marked unread again at most once in this time, and only when the overlap changed. */
	overlapUnreadSec: 10 * 60,
	/** Notes one sender may leave for one session in `windowSec`, and keeps among its kind's. */
	perSender: 10,
	windowSec: 10 * 60,
	/** How long a note lives. */
	ttlSec: 24 * 60 * 60,
	/** Notes one read lists. */
	list: 20,
} as const;

/** Who left a note. `pdmux` is the server itself (the overlap note). */
export const NOTE_SENDER_KINDS = ['session', 'run', 'person', 'pdmux'] as const;
export type NoteSenderKind = (typeof NOTE_SENDER_KINDS)[number];

export const NOTE_KINDS = ['text', 'overlap'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export interface NoteProblem {
	code: 'NOTE_EMPTY' | 'NOTE_TOO_LONG' | 'NOTE_TOO_MANY_LINES';
	message: string;
}

/**
 * The text a note keeps: line ends made `\n`, tabs made spaces, every unsafe character
 * (`dropUnsafeText`) removed, no NUL and no half of a character, trailing spaces of each line
 * and blank lines at both ends dropped.
 *
 * ⚠ NO LONE SURROGATE. A UTF-16 cut made elsewhere can leave half of an emoji; SQLite stores
 * it, PostgreSQL's `jsonb` refuses it, and every reader gets a broken character. The shared cut
 * (`cutText`), at a length no text reaches, is the shared cleaner: it cuts nothing and puts
 * U+FFFD where half a character was.
 */
export function cleanNoteText(raw: string): string {
	const lines = dropUnsafeText(
		cutText(raw, Number.POSITIVE_INFINITY)
			.replace(/\r\n?/g, '\n')
			.replace(/\t/g, ' '),
		{ lines: true },
	)
		.split('\n')
		.map((line) => line.trimEnd());
	while (lines.length > 0 && lines[0]?.trim() === '') lines.shift();
	while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop();
	return lines.join('\n');
}

/** Why the cleaned `text` cannot be a note, or null. */
export function noteTextProblem(text: string): NoteProblem | null {
	if (text.trim() === '') return { code: 'NOTE_EMPTY', message: 'The note has no text.' };
	if (textLength(text) > NOTE_LIMITS.text) {
		return { code: 'NOTE_TOO_LONG', message: `A note is at most ${NOTE_LIMITS.text} characters.` };
	}
	if (text.split('\n').length > NOTE_LIMITS.lines) {
		return { code: 'NOTE_TOO_MANY_LINES', message: `A note is at most ${NOTE_LIMITS.lines} lines.` };
	}
	return null;
}
