/**
 * An AI CLI's conversation, read from what the CLI writes down: the transcript file it keeps on its host, or the `stream-json`
 * output a command prints. Both are JSON lines, and the lines that hold the conversation have the same shape in both.
 *
 * ⚠ EVERY CHARACTER OF IT IS UNTRUSTED. The CLI repeats what web pages, issues and commands said, and whoever can write to the
 * file can write anything. Nothing here throws, every text is cut, and what is returned is text to be shown as text.
 *
 * ⚠ THE CLI MAY CHANGE ITS FILE WITH ANY VERSION. A line that is no JSON object and a kind of line that is not known are left out
 * and counted, so that a page can say that something is missing rather than show a conversation with a hole in it.
 */
import { cutText, textLength } from './workflow-task.js';

/** The most one prompt or answer keeps, one tool's input and one tool's result, in characters (code points). */
export const CONVERSATION_TEXT_MAX = 8_000;
export const CONVERSATION_INPUT_MAX = 1_000;
export const CONVERSATION_RESULT_MAX = 4_000;
/** The most entries an answer holds, and the most characters in all of them together: the newest stay, and `from` says where they begin. */
export const CONVERSATION_ENTRIES_MAX = 400;
export const CONVERSATION_TOTAL_MAX = 400_000;
const NAME_MAX = 120;

/** The line the host's agent puts between the two ends of an output that was too long (`sys/exec.go`). */
export const OUTPUT_CUT_LINE = /^… \d+ bytes cut …$/m;

interface EntryBase {
	/** Names the entry in one conversation, and the same one when it is read again. */
	id: string;
	/** When it was written down, where the CLI says so. */
	at: string | null;
	/** It belongs to an agent the AI started, not to the conversation itself. */
	subagent: boolean;
	/** How many parts of it are not text (a picture, a file): they are not here. */
	others: number;
}

/** What the AI was given to read. `program`: not typed as a prompt, but put there by the CLI or by another agent. */
export interface ConversationPrompt extends EntryBase {
	kind: 'prompt';
	program: boolean;
	text: string;
	cut: boolean;
}

export interface ConversationAnswer extends EntryBase {
	kind: 'answer';
	text: string;
	cut: boolean;
}

/** A tool the AI used. `name` is null where the line that names it is not here. */
export interface ConversationTool extends EntryBase {
	kind: 'tool';
	name: string | null;
	/** What it was used on, short: the command, the file, or the whole input as JSON. */
	input: string;
	inputCut: boolean;
	/** Null until the result is there. */
	result: string | null;
	resultCut: boolean;
	failed: boolean;
	/** The CLI's own id of the call, which its result names: where the two were read apart, this joins them. Null where it has none. */
	call: string | null;
}

/** Text that is missing between what is before it and what is after it. */
export interface ConversationGap {
	kind: 'gap';
	id: string;
	/** What is missing is one line of the file that is longer than what is read of it at once. */
	longLine?: true;
}

export type ConversationEntry = ConversationPrompt | ConversationAnswer | ConversationTool | ConversationGap;

export interface Conversation {
	/** Oldest first. */
	entries: ConversationEntry[];
	/** There was more before the first entry: it was not read, or it is more than an answer holds. */
	startMissing: boolean;
	/** Lines that are no JSON object. */
	broken: number;
	/** Lines of a kind that is not known here. */
	unknown: number;
}

/** One part of a conversation's file. ⚠ PLACES IN THE FILE ARE BYTES, not characters: the host reads bytes, and most of this is UTF-8. */
export interface ConversationPart extends Conversation {
	/**
	 * Where this part begins in the file: everything from this byte on was read, so the part before it ends here, and 0 is the start of
	 * the conversation. The beginning of a line, or a place inside one that is too long to be read.
	 */
	from: number;
}

/** A piece of a text that came in pieces; `missing`: text before it is not here. */
export interface ConversationPiece {
	text: string;
	missing: boolean;
}

type Json = Record<string, unknown>;

/**
 * Kinds of lines that hold no part of the conversation, so leaving them out leaves nothing out: the CLI's notes for itself. Seen
 * in version 2.1.352. ⚠ SOME OF THEM REPEAT MESSAGES OR HOLD THE SYSTEM PROMPT (`api-request-blob`, `attachment`): a line is
 * read for its kind, never because it has a message in it.
 */
const NOTES: ReadonlySet<string> = new Set([
	'agent-name', 'ai-title', 'api-request', 'api-request-blob', 'api-request-route', 'api-request-shape', 'atis-latch', 'attachment', 'auth_status',
	'bridge-session', 'call-started', 'control_request', 'control_response', 'cost-state', 'custom-title', 'data-flow-records', 'derived-from', 'file-history-delta',
	'file-history-snapshot', 'last-prompt', 'mode', 'permission-mode', 'pr-link', 'progress', 'queue-operation', 'rate_limit_event', 'result',
	'session-owner', 'stream_event', 'summary', 'system', 'tool_progress', 'tool_use_summary', 'tools-used',
]);

/** Blocks that are the AI's thinking: never shown, and said nowhere. */
const THINKING: ReadonlySet<string> = new Set(['thinking', 'redacted_thinking']);

/** The part of a tool's input that says what it was used on, by what the CLI's own tools call it. */
const TELLING = ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'] as const;

const record = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

function parsed(line: string): Json | null {
	try {
		return record(JSON.parse(line));
	} catch {
		return null;
	}
}

function bounded(text: string, max: number): { text: string; cut: boolean } {
	return { text: cutText(text, max), cut: textLength(text) > max };
}

const ISO = /^\d{4}-\d\d-\d\dT[\d:.]{5,15}Z$/;
const timeOf = (line: Json): string | null => (typeof line.timestamp === 'string' && ISO.test(line.timestamp) && Number.isFinite(Date.parse(line.timestamp)) ? line.timestamp : null);

function inputOf(input: unknown): { text: string; cut: boolean } {
	const given = record(input);
	const told = given ? TELLING.map((key) => textOf(given[key])).find((value) => value !== '') : undefined;
	if (told !== undefined) return bounded(told, CONVERSATION_INPUT_MAX);
	if (input === undefined || input === null || (given && Object.keys(given).length === 0)) return { text: '', cut: false };
	return bounded(JSON.stringify(input), CONVERSATION_INPUT_MAX);
}

/** The text of a message or a tool's result, and how many of its parts are something else. */
function partsText(content: unknown): { text: string; others: number } {
	if (typeof content === 'string') return { text: content, others: 0 };
	if (!Array.isArray(content)) return { text: '', others: 0 };
	const texts: string[] = [];
	let others = 0;
	for (const part of content) {
		const value = record(part);
		if (value?.type === 'text' && typeof value.text === 'string') texts.push(value.text);
		else others += 1;
	}
	return { text: texts.join('\n'), others };
}

/** What one line says of a conversation, before it is known which lines an answer has room for. */
type Said =
	| { kind: 'entry'; own: unknown; block: number; entry: Omit<ConversationPrompt, 'id'> | Omit<ConversationAnswer, 'id'> | Omit<ConversationTool, 'id'> }
	| { kind: 'result'; own: unknown; block: number; at: string | null; subagent: boolean; call: string; text: string; cut: boolean; others: number; failed: boolean };

interface ReadLine {
	/** Where it begins in the file, where that is known. */
	at: number | null;
	said: Said[];
	skipped: 'broken' | 'unknown' | null;
	/** Text is missing before it. */
	gap: boolean;
}

/** The CLI's own id of a tool's call, as a call and its result name it; empty for none. */
const callOf = (id: unknown): string => (typeof id === 'string' && /^[\w-]{1,80}$/.test(id) ? id : '');

/** What a line of the CLI says; `part`: it may be only a part of a line, and then it is not broken. */
function readLine(text: string, at: number | null, part: boolean, gap = false): ReadLine {
	const read: ReadLine = { at, said: [], skipped: null, gap };
	if (text.trim() === '') return read;
	const line = parsed(text);
	if (!line) return { ...read, skipped: part ? null : 'broken' };
	const kind = textOf(line.type);
	if (kind === 'user' || kind === 'assistant') return { ...read, said: saidIn(line) };
	return { ...read, skipped: NOTES.has(kind) ? null : 'unknown' };
}

function saidIn(line: Json): Said[] {
	const content = record(line.message)?.content;
	const base = { at: timeOf(line), subagent: line.isSidechain === true || (typeof line.parent_tool_use_id === 'string' && line.parent_tool_use_id !== '') };
	const blocks = Array.isArray(content) ? content.map(record).filter((block) => block !== null) : [];
	const said: Said[] = [];
	const result = (block: Json, index: number): void => {
		const { text, others } = partsText(block.content);
		said.push({ kind: 'result', own: line.uuid, block: index, ...base, call: callOf(block.tool_use_id), ...bounded(text, CONVERSATION_RESULT_MAX), others, failed: block.is_error === true });
	};
	if (line.type === 'user') {
		for (const [index, block] of blocks.entries()) if (block.type === 'tool_result') result(block, index);
		// The CLI's own words to the AI (a skill's text, a reminder), which its own screen does not show either.
		if (line.isMeta === true) return said;
		const { text, others } = partsText(Array.isArray(content) ? blocks.filter((block) => block.type !== 'tool_result') : content);
		if (text.trim() === '' && others === 0) return said;
		// Without a word on where it comes from it is what the CLI was given; the CLI names the rest itself.
		const from = record(line.origin)?.kind ?? line.origin ?? 'human';
		const program = from !== 'human' || line.isCompactSummary === true || base.subagent;
		said.push({ kind: 'entry', own: line.uuid, block: 0, entry: { kind: 'prompt', ...base, others, program, ...bounded(text, CONVERSATION_TEXT_MAX) } });
		return said;
	}
	if (typeof content === 'string') blocks.push({ type: 'text', text: content });
	for (const [index, block] of blocks.entries()) {
		const type = textOf(block.type);
		if (THINKING.has(type)) continue;
		if (type === 'text') {
			const text = textOf(block.text);
			if (text.trim() !== '') said.push({ kind: 'entry', own: line.uuid, block: index, entry: { kind: 'answer', ...base, others: 0, ...bounded(text, CONVERSATION_TEXT_MAX) } });
		} else if (type.endsWith('tool_use')) {
			const { text: input, cut: inputCut } = inputOf(block.input);
			const name = cutText(textOf(block.name), NAME_MAX) || null;
			said.push({ kind: 'entry', own: block.id, block: 0, entry: { kind: 'tool', ...base, others: 0, name, input, inputCut, result: null, resultCut: false, failed: false, call: callOf(block.id) || null } });
		} else if (type.endsWith('tool_result')) result(block, index);
		else said.push({ kind: 'entry', own: line.uuid, block: index, entry: { kind: 'answer', ...base, others: 1, text: '', cut: false } });
	}
	return said;
}

/** The lines of each piece; the first and the last of one may be only a part of a line. */
function linesOf(pieces: readonly ConversationPiece[], growing: boolean): ReadLine[] {
	return pieces.flatMap((piece, index) => {
		const lines = piece.text.split('\n');
		return lines.map((line, at) => {
			const partAtStart = at === 0 && piece.missing;
			const partAtEnd = at === lines.length - 1 && (index < pieces.length - 1 || growing);
			return readLine(line, null, partAtStart || partAtEnd, at === 0 && piece.missing && index > 0);
		});
	});
}

/** An output with the agent's own cut in its middle, as the two pieces it is. */
function cutPieces(text: string, startCut: boolean): ConversationPiece[] {
	const cut = OUTPUT_CUT_LINE.exec(text);
	if (!cut) return [{ text, missing: startCut }];
	return [{ text: text.slice(0, cut.index).replace(/\n$/, ''), missing: startCut }, { text: text.slice(cut.index + cut[0].length).replace(/^\n/, ''), missing: true }];
}

const sizeOf = (entry: { kind: string; text?: string; input?: string; result?: string | null }): number => (entry.text?.length ?? 0) + (entry.input?.length ?? 0) + (entry.result?.length ?? 0);

/**
 * The first of the newest lines that an answer has room for. ⚠ WHOLE LINES: what is left out is read with the part before this one,
 * which ends at the beginning of a line. At least one line that says something stays.
 */
function firstWithRoom(lines: readonly ReadLine[]): number {
	let entries = 0;
	let total = 0;
	/** Calls whose result is in: the two are one entry. */
	const results = new Set<string>();
	for (let index = lines.length - 1; index >= 0; index--) {
		const { said, gap } = lines[index]!;
		let [more, size] = [gap ? 1 : 0, 0];
		for (const one of [...said].reverse()) {
			size += one.kind === 'result' ? one.text.length : sizeOf(one.entry);
			if (one.kind === 'entry' && one.entry.kind === 'tool' && one.entry.call !== null && results.delete(one.entry.call)) continue;
			if (one.kind === 'result' && one.call !== '') results.add(one.call);
			more += 1;
		}
		if (entries > 0 && (entries + more > CONVERSATION_ENTRIES_MAX || total + size > CONVERSATION_TOTAL_MAX)) return index + 1;
		entries += more;
		total += size;
	}
	return 0;
}

/** The entries of lines, oldest first. A line of a file gives its place to their ids, so that two parts of one file never share an id. */
function entriesOf(lines: readonly ReadLine[]): ConversationEntry[] {
	const entries: ConversationEntry[] = [];
	const tools = new Map<string, ConversationTool>();
	const ids = new Set<string>();
	let count = 0;
	const put = <T extends ConversationEntry>(entry: T): T => {
		ids.add(entry.id);
		entries.push(entry);
		return entry;
	};
	for (const { at, said, gap } of lines) {
		/** The CLI's own id of a line or a tool, if no other entry has it: a page draws each entry by its id, and two of one would stop it. */
		const idOf = (given: unknown, block: number, index: number): string => {
			count += 1;
			const own = typeof given === 'string' && /^[\w-]{8,80}$/.test(given) ? given : '';
			if (at !== null) return `${own}@${at}.${index}`;
			return own !== '' && !ids.has(`${own}:${block}`) ? `${own}:${block}` : `n${count}`;
		};
		if (gap && entries.length > 0) put({ kind: 'gap', id: idOf(null, 0, -1) });
		for (const [index, one] of said.entries()) {
			if (one.kind === 'entry') {
				const entry = put({ ...one.entry, id: idOf(one.own, one.block, index) } as ConversationEntry);
				if (entry.kind === 'tool' && entry.call !== null) tools.set(entry.call, entry);
				continue;
			}
			let tool = tools.get(one.call);
			if (!tool || tool.result !== null) {
				// The line with its name is before the part that was read.
				tool = put({ kind: 'tool', id: idOf(one.own, one.block, index), at: one.at, subagent: one.subagent, others: 0, name: null, input: '', inputCut: false, result: null, resultCut: false, failed: false, call: one.call || null });
			}
			Object.assign(tool, { result: one.text, resultCut: one.cut, others: one.others, failed: one.failed });
		}
	}
	return entries;
}

/** The newest entries there is room for where a single line holds more than that, with a gap for the rest of it. */
function withinRoom(entries: ConversationEntry[]): ConversationEntry[] {
	let first = entries.length;
	let total = 0;
	while (first > 0 && entries.length - first < CONVERSATION_ENTRIES_MAX) {
		total += sizeOf(entries[first - 1]!);
		if (total > CONVERSATION_TOTAL_MAX && first < entries.length) break;
		first -= 1;
	}
	return first === 0 ? entries : [{ kind: 'gap', id: `${entries[first]!.id}-rest` }, ...entries.slice(first)];
}

function conversationIn(lines: readonly ReadLine[]): { conversation: Omit<Conversation, 'startMissing'>; first: number } {
	const first = firstWithRoom(lines);
	const kept = lines.slice(first);
	const skipped = (why: ReadLine['skipped']): number => kept.filter((line) => line.skipped === why).length;
	return { conversation: { entries: withinRoom(entriesOf(kept)), broken: skipped('broken'), unknown: skipped('unknown') }, first };
}

/**
 * The conversation in a text of JSON lines, or in the pieces of one.
 *
 * `startCut` says that the text is the end of a longer one: its first line may then be the end of a line, and is left out unless it
 * is whole. `growing` says the same of its last line, which is still being written. Neither is counted as broken. An output the
 * host's agent cut in its middle is read as its two ends, with a gap between them.
 */
export function readConversation(source: string | readonly ConversationPiece[], options: { startCut?: boolean; growing?: boolean } = {}): Conversation {
	const pieces = typeof source === 'string' ? cutPieces(source, options.startCut === true) : source;
	const { conversation, first } = conversationIn(linesOf(pieces, options.growing === true));
	return { ...conversation, startMissing: first > 0 || pieces[0]?.missing === true };
}

const NEWLINE = 0x0a;

/**
 * The part of a conversation in a piece of its file that begins at byte `at`. Asked for again with a piece that ends at `from`, it
 * goes on where this one began: what did not fit here is in the next one, and nothing is in both.
 *
 * ⚠ THE BYTES ARE SPLIT, NOT THE TEXT: a piece may begin inside a character, and a text made of that has another length.
 *
 * `growing`: the last line may still be written. `earlier`: the piece ends where a part that was read before begins; if that is inside
 * a line, the line was too long, and has been said to be left out there.
 */
export function readConversationPart(bytes: Uint8Array, { at, growing = false, earlier = false }: { at: number; growing?: boolean; earlier?: boolean }): ConversationPart {
	const decoder = new TextDecoder();
	const lines: ReadLine[] = [];
	const ended = bytes.at(-1) === NEWLINE;
	for (let start = 0; start < bytes.length; ) {
		const newline = bytes.indexOf(NEWLINE, start);
		const end = newline === -1 ? bytes.length : newline;
		const text = decoder.decode(bytes.subarray(start, end));
		// The end of a line is no whole object, and the whole line is in the part before this one.
		if (start > 0 || at === 0 || parsed(text)) lines.push(readLine(text, at + start, newline === -1 && (growing || earlier)));
		start = end + 1;
	}
	if (lines.length === 0 && bytes.length > 0) {
		// Not one line begins here: it is longer than the piece. It is said to be left out once, where it ends.
		const left = ended || (!earlier && !growing);
		return { entries: left ? [{ kind: 'gap', id: `line@${at + bytes.length}`, longLine: true }] : [], startMissing: true, broken: 0, unknown: 0, from: at };
	}
	const { conversation, first } = conversationIn(lines);
	const from = lines[first]?.at ?? at;
	return { ...conversation, startMissing: from > 0, from };
}

/** The steps whose output says where a conversation is kept: a command that reports it, Claude run without a screen, and those that work in an AI CLI's session. */
const WITH_CONVERSATION: ReadonlySet<string> = new Set(['host.exec', 'agent.run', 'agent.start', 'agent.prompt', 'agent.wait', 'agent.task']);
/** Those that begin a conversation with each attempt, so that an earlier one can name another. */
const EACH_ATTEMPT: ReadonlySet<string> = new Set(['host.exec', 'agent.run']);

/** Where one attempt of a step says its conversation is kept. */
export interface ConversationPlace {
	/** The attempt's number, as the run page counts them: the first one is 1. */
	attempt: number;
	/** The attempt the step is on, or ended with. */
	current: boolean;
	path: string;
}

/**
 * The conversations a step names, oldest attempt first, from nothing but the step's own output. The page offers these and the
 * server reads these: what a caller sends picks one by its number and never names a file.
 */
export function conversationPlaces(step: { nodeType: string; output: Record<string, unknown> | null | undefined }): ConversationPlace[] {
	const { output } = step;
	if (!output || !WITH_CONVERSATION.has(step.nodeType)) return [];
	const earlier = EACH_ATTEMPT.has(step.nodeType) && Array.isArray(output.previousAttempts) ? output.previousAttempts.map(record) : [];
	const dropped = typeof output.earlierAttempts === 'number' && Number.isSafeInteger(output.earlierAttempts) && output.earlierAttempts > 0 ? output.earlierAttempts : 0;
	const before = earlier.length === 0 ? 0 : dropped;
	return [...earlier.map((attempt) => attempt?.transcriptPath), output.transcriptPath].flatMap((path, index) =>
		typeof path === 'string' && path !== '' ? [{ attempt: before + index + 1, current: index === earlier.length, path }] : [],
	);
}
