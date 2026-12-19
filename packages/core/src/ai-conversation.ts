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
/** The most entries an answer holds, and the most characters in all of them together: the newest stay. */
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
}

/** Text that is missing between what is before it and what is after it. */
export interface ConversationGap {
	kind: 'gap';
	id: string;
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

/** The lines of each piece, and which of them may be only a part of a line. */
function* linesOf(pieces: readonly ConversationPiece[], growing: boolean): Generator<{ line: string; part: boolean; gap: boolean }> {
	for (const [index, piece] of pieces.entries()) {
		const lines = piece.text.split('\n');
		const last = lines.length - 1;
		for (const [at, line] of lines.entries()) {
			const partAtStart = at === 0 && piece.missing;
			const partAtEnd = at === last && (index < pieces.length - 1 || growing);
			yield { line, part: partAtStart || partAtEnd, gap: at === 0 && piece.missing && index > 0 };
		}
	}
}

/** An output with the agent's own cut in its middle, as the two pieces it is. */
function cutPieces(text: string, startCut: boolean): ConversationPiece[] {
	const cut = OUTPUT_CUT_LINE.exec(text);
	if (!cut) return [{ text, missing: startCut }];
	return [{ text: text.slice(0, cut.index).replace(/\n$/, ''), missing: startCut }, { text: text.slice(cut.index + cut[0].length).replace(/^\n/, ''), missing: true }];
}

/** The newest entries that an answer may hold, and whether older ones were left out. */
function newest(entries: ConversationEntry[]): { kept: ConversationEntry[]; dropped: boolean } {
	let first = entries.length;
	let total = 0;
	while (first > 0 && entries.length - first < CONVERSATION_ENTRIES_MAX) {
		const entry = entries[first - 1]!;
		if (entry.kind === 'tool') total += entry.input.length + (entry.result?.length ?? 0);
		else if (entry.kind !== 'gap') total += entry.text.length;
		if (total > CONVERSATION_TOTAL_MAX && first < entries.length) break;
		first -= 1;
	}
	return { kept: entries.slice(first), dropped: first > 0 };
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
	const entries: ConversationEntry[] = [];
	const tools = new Map<string, ConversationTool>();
	const ids = new Set<string>();
	let broken = 0;
	let unknown = 0;
	let count = 0;

	/** The CLI's own id of a line or a tool, if no other entry has it: a page draws each entry by its id, and two of one would stop it. */
	const idOf = (given: unknown, block = 0): string => {
		count += 1;
		const own = typeof given === 'string' && /^[\w-]{8,80}$/.test(given) ? `${given}:${block}` : '';
		const id = own !== '' && !ids.has(own) ? own : `n${count}`;
		ids.add(id);
		return id;
	};

	const prompt = (line: Json, base: Omit<EntryBase, 'id' | 'others'>, content: unknown): void => {
		const { text, others } = partsText(content);
		if (text.trim() === '' && others === 0) return;
		// Without a word on where it comes from it is what the CLI was given; the CLI names the rest itself.
		const from = record(line.origin)?.kind ?? line.origin ?? 'human';
		const program = from !== 'human' || line.isCompactSummary === true || base.subagent;
		entries.push({ kind: 'prompt', id: idOf(line.uuid), ...base, others, program, ...bounded(text, CONVERSATION_TEXT_MAX) });
	};

	const result = (line: Json, base: Omit<EntryBase, 'id' | 'others'>, block: Json, index: number): void => {
		const { text, others } = partsText(block.content);
		const said = bounded(text, CONVERSATION_RESULT_MAX);
		const key = textOf(block.tool_use_id);
		let tool = tools.get(key);
		if (!tool || tool.result !== null) {
			// The line with its name is before the part that was read.
			tool = { kind: 'tool', id: idOf(line.uuid, index), ...base, others: 0, name: null, input: '', inputCut: false, result: null, resultCut: false, failed: false };
			entries.push(tool);
		}
		tool.result = said.text;
		tool.resultCut = said.cut;
		tool.others = others;
		tool.failed = block.is_error === true;
	};

	const message = (line: Json): void => {
		const said = record(line.message);
		const content = said?.content;
		const base = { at: timeOf(line), subagent: line.isSidechain === true || (typeof line.parent_tool_use_id === 'string' && line.parent_tool_use_id !== '') };
		const blocks = Array.isArray(content) ? content.map(record).filter((block) => block !== null) : [];
		if (line.type === 'user') {
			for (const [index, block] of blocks.entries()) if (block.type === 'tool_result') result(line, base, block, index);
			// The CLI's own words to the AI (a skill's text, a reminder), which its own screen does not show either.
			if (line.isMeta === true) return;
			prompt(line, base, Array.isArray(content) ? blocks.filter((block) => block.type !== 'tool_result') : content);
			return;
		}
		if (typeof content === 'string') blocks.push({ type: 'text', text: content });
		for (const [index, block] of blocks.entries()) {
			const type = textOf(block.type);
			if (THINKING.has(type)) continue;
			if (type === 'text') {
				const text = textOf(block.text);
				if (text.trim() !== '') entries.push({ kind: 'answer', id: idOf(line.uuid, index), ...base, others: 0, ...bounded(text, CONVERSATION_TEXT_MAX) });
			} else if (type.endsWith('tool_use')) {
				const { text: input, cut: inputCut } = inputOf(block.input);
				const tool: ConversationTool = { kind: 'tool', id: idOf(block.id), ...base, others: 0, name: cutText(textOf(block.name), NAME_MAX) || null, input, inputCut, result: null, resultCut: false, failed: false };
				if (textOf(block.id) !== '') tools.set(textOf(block.id), tool);
				entries.push(tool);
			} else if (type.endsWith('tool_result')) result(line, base, block, index);
			else entries.push({ kind: 'answer', id: idOf(line.uuid, index), ...base, others: 1, text: '', cut: false });
		}
	};

	for (const { line, part, gap } of linesOf(pieces, options.growing === true)) {
		if (gap && entries.length > 0) entries.push({ kind: 'gap', id: idOf(null) });
		if (line.trim() === '') continue;
		const value = parsed(line);
		if (!value) {
			if (!part) broken += 1;
			continue;
		}
		const kind = textOf(value.type);
		if (kind === 'user' || kind === 'assistant') message(value);
		else if (!NOTES.has(kind)) unknown += 1;
	}
	const { kept, dropped } = newest(entries);
	return { entries: kept, startMissing: dropped || pieces[0]?.missing === true, broken, unknown };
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
