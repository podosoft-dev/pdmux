import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
	CONVERSATION_ENTRIES_MAX,
	CONVERSATION_INPUT_MAX,
	CONVERSATION_RESULT_MAX,
	CONVERSATION_TEXT_MAX,
	CONVERSATION_TOTAL_MAX,
	conversationPlaces,
	readConversation,
	textLength,
	type Conversation,
	type ConversationEntry,
	type ConversationTool,
} from '../src/index.js';

/** Both were written by the CLI itself (2.1.352) in one run: its file, resumed once, and what it printed. Only ids, paths and the CLI's notes are replaced. */
const file = readFileSync(new URL('./fixtures/conversation-transcript.jsonl', import.meta.url), 'utf8');
const stream = readFileSync(new URL('./fixtures/conversation-stream.jsonl', import.meta.url), 'utf8');

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const user = (content: unknown, over: Record<string, unknown> = {}): string => line({ type: 'user', message: { role: 'user', content }, ...over });
const ai = (content: unknown, over: Record<string, unknown> = {}): string => line({ type: 'assistant', message: { role: 'assistant', content }, ...over });
const answer = (text: string, over: Record<string, unknown> = {}): string => ai([{ type: 'text', text }], over);
const call = (id: string, input: unknown, name = 'Bash'): string => ai([{ type: 'tool_use', id, name, input }]);
const result = (id: string, content: unknown, over: Record<string, unknown> = {}): string => user([{ type: 'tool_result', tool_use_id: id, content, ...over }]);

const brief = (entry: ConversationEntry): string => {
	if (entry.kind === 'gap') return 'gap';
	if (entry.kind === 'tool') return `tool ${entry.name}(${entry.input}) ${entry.failed ? 'failed ' : ''}-> ${entry.result}`;
	return `${entry.kind}${entry.subagent ? ' of a subagent' : ''}: ${entry.text}`;
};
const briefs = (conversation: Conversation): string[] => conversation.entries.map(brief);

describe('[TC-PDAUTO-381] what the CLI wrote is read as a conversation', () => {
	it('[TC-PDAUTO-381] its transcript file: each prompt, answer and tool with its result, in order', () => {
		const conversation = readConversation(file);
		expect(conversation.entries.map((entry) => entry.kind)).toEqual(['prompt', 'tool', 'answer', 'prompt', 'tool', 'answer']);
		expect(conversation).toMatchObject({ startMissing: false, broken: 0, unknown: 0 });
		const [asked, read, said, again, missing, last] = briefs(conversation);
		expect(asked).toMatch(/^prompt: 이 폴더의 notes\.txt/);
		expect(read).toBe('tool Bash(cat notes.txt) -> 주문 화면의 속도를 잰다 🚀\n- 첫 화면 1.8초\n- 목록 600줄');
		expect(said).toContain('[문서](https://example.com/docs)');
		expect(again).toContain('missing.txt');
		expect(missing).toBe('tool Bash(cat missing.txt) failed -> Exit code 1\ncat: missing.txt: No such file or directory');
		expect(last).toContain('No such file or directory');
		expect(conversation.entries.every((entry) => entry.kind === 'gap' || (entry.at !== null && !entry.subagent))).toBe(true);
	});

	it('[TC-PDAUTO-381] its stream-json output is the same conversation, without the prompt it was started with', () => {
		const printed = readConversation(stream);
		expect(printed).toMatchObject({ startMissing: false, broken: 0, unknown: 0 });
		expect(briefs(printed)).toEqual(briefs(readConversation(file)).slice(1, 3));
	});

	it('[TC-PDAUTO-381] no thinking, no system prompt and no note of the CLI is in it', () => {
		for (const source of [file, stream]) {
			// The fixtures do hold them.
			expect(source).toMatch(/THOUGHT/);
			expect(source).toMatch(/NOTE OF THE CLI/);
			expect(JSON.stringify(readConversation(source))).not.toMatch(/THOUGHT|SYSTEM PROMPT|NOTE OF THE CLI/);
		}
		expect(file).toContain('SYSTEM PROMPT');
	});

	it('[TC-PDAUTO-381] an output whose middle the agent cut is read as its two ends, with a gap that is no broken line', () => {
		const [head, tail] = [answer('first') + answer('second').slice(0, 60), answer('lost').slice(-30) + answer('last')];
		const conversation = readConversation(`${head}\n… 12345 bytes cut …\n${tail}`);
		expect(briefs(conversation)).toEqual(['answer: first', 'gap', 'answer: last']);
		expect(conversation).toMatchObject({ startMissing: false, broken: 0, unknown: 0 });
		// The same from the pieces of a live output.
		const pieces = [{ text: head, missing: false }, { text: tail, missing: true }];
		expect(briefs(readConversation(pieces, { growing: true }))).toEqual(['answer: first', 'gap', 'answer: last']);
		expect(readConversation([{ text: tail, missing: true }], { growing: true })).toMatchObject({ startMissing: true, broken: 0 });
	});
});

describe('[TC-PDAUTO-378] what is missing from a conversation is said', () => {
	it('[TC-PDAUTO-378] a first line that was cut is left out, and the start is missing', () => {
		const end = (answer('lost') + answer('kept')).slice(20);
		expect(readConversation(end, { startCut: true })).toMatchObject({ startMissing: true, broken: 0, unknown: 0 });
		expect(briefs(readConversation(end, { startCut: true }))).toEqual(['answer: kept']);
		// A cut between two lines loses none.
		expect(briefs(readConversation(answer('whole') + answer('kept'), { startCut: true }))).toEqual(['answer: whole', 'answer: kept']);
		// Only the first line is forgiven.
		expect(readConversation(`${end}{"type":"assis\n`, { startCut: true }).broken).toBe(1);
		expect(readConversation(end).broken).toBe(1);
	});

	it('[TC-PDAUTO-378] broken lines and lines of a kind nobody knows are skipped and counted, each for itself', () => {
		const conversation = readConversation(`${answer('one')}{"type":"assistant","mess\nnot json\n[1]\n${line({ type: 'new-kind', message: { content: 'text' } })}${line({ message: {} })}\n${answer('two')}`);
		expect(briefs(conversation)).toEqual(['answer: one', 'answer: two']);
		expect(conversation).toMatchObject({ broken: 3, unknown: 2, startMissing: false });
	});

	it('[TC-PDAUTO-378] a last line that is still being written is broken only once nothing more comes', () => {
		const text = `${answer('one')}{"type":"assis`;
		expect(readConversation(text, { growing: true }).broken).toBe(0);
		expect(readConversation(text).broken).toBe(1);
	});

	it('[TC-PDAUTO-378] a result whose call is before the part that was read stands without a name, and a call without a result has none', () => {
		const { entries } = readConversation(result('toolu_before', 'out') + call('toolu_after', { command: 'sleep 9' }));
		expect(entries.map(brief)).toEqual(['tool null() -> out', 'tool Bash(sleep 9) -> null']);
	});

	it('[TC-PDAUTO-378] each text is cut on whole characters and says so', () => {
		const long = '🚀'.repeat(CONVERSATION_TEXT_MAX + 1);
		const { entries } = readConversation(user(long) + answer(long) + call('toolu_1', { command: long }) + result('toolu_1', long) + answer('🚀'.repeat(CONVERSATION_TEXT_MAX)));
		const [asked, said, tool, whole] = entries as [ConversationEntry, ConversationEntry, ConversationTool, ConversationEntry];
		for (const entry of [asked, said]) {
			expect(entry).toMatchObject({ cut: true });
			expect('text' in entry && entry.text === '🚀'.repeat(CONVERSATION_TEXT_MAX)).toBe(true);
		}
		expect([tool.inputCut, tool.resultCut]).toEqual([true, true]);
		expect([textLength(tool.input), textLength(tool.result ?? '')]).toEqual([CONVERSATION_INPUT_MAX, CONVERSATION_RESULT_MAX]);
		expect(whole).toMatchObject({ cut: false });
	});

	it('[TC-PDAUTO-378] of too many entries, or too much text in all, the newest stay', () => {
		const many = readConversation(Array.from({ length: CONVERSATION_ENTRIES_MAX + 5 }, (_, index) => answer(`n${index}`)).join(''));
		expect(many.entries).toHaveLength(CONVERSATION_ENTRIES_MAX);
		expect(many.startMissing).toBe(true);
		expect(brief(many.entries.at(-1)!)).toBe(`answer: n${CONVERSATION_ENTRIES_MAX + 4}`);
		const big = readConversation(Array.from({ length: CONVERSATION_TOTAL_MAX / CONVERSATION_TEXT_MAX + 10 }, () => answer('x'.repeat(CONVERSATION_TEXT_MAX))).join(''));
		expect(big.entries).toHaveLength(CONVERSATION_TOTAL_MAX / CONVERSATION_TEXT_MAX);
		expect(big.startMissing).toBe(true);
	});
});

describe('[TC-PDAUTO-375] who said what', () => {
	it('[TC-PDAUTO-375] what a program put in the place of a prompt is told apart, and the CLI\'s own words are left out', () => {
		const { entries, unknown } = readConversation(
			user('typed', { origin: { kind: 'human' } }) + user('no word on it') + user('a task ended', { origin: { kind: 'task-notification' } }) + user('what was before', { isCompactSummary: true }) + user('a reminder', { isMeta: true }),
		);
		expect(entries.map((entry) => entry.kind === 'prompt' && [entry.text, entry.program])).toEqual([['typed', false], ['no word on it', false], ['a task ended', true], ['what was before', true]]);
		expect(unknown).toBe(0);
	});

	it('[TC-PDAUTO-375] an agent the AI started is marked in both shapes', () => {
		const { entries } = readConversation(answer('main') + answer('helper', { isSidechain: true }) + answer('helper too', { parent_tool_use_id: 'toolu_1' }) + user('do this', { isSidechain: true }));
		expect(entries.map((entry) => entry.kind !== 'gap' && entry.subagent)).toEqual([false, true, true, true]);
		expect(entries[3]).toMatchObject({ kind: 'prompt', program: true });
	});

	it('[TC-PDAUTO-375] a tool shows what it was used on: the telling part of its input, else all of it', () => {
		const inputs = [{ command: 'ls', description: 'List' }, { file_path: '/a.ts', old_string: 'x' }, { a: 1, b: ['c'] }, {}, 'plain'];
		const { entries } = readConversation(inputs.map((input, index) => call(`toolu_${index}xxxxxx`, input)).join(''));
		expect(entries.map((entry) => entry.kind === 'tool' && entry.input)).toEqual(['ls', '/a.ts', '{"a":1,"b":["c"]}', '', '"plain"']);
	});

	it('[TC-PDAUTO-375] a picture in a result or a prompt is counted, not shown', () => {
		const picture = { type: 'image', source: { data: 'AAAA' } };
		const { entries } = readConversation(call('toolu_1', { file_path: 'a.png' }, 'Read') + result('toolu_1', [{ type: 'text', text: 'one' }, picture, { type: 'text', text: 'two' }]) + user([picture]));
		expect(entries).toMatchObject([{ kind: 'tool', result: 'one\ntwo', others: 1 }, { kind: 'prompt', text: '', others: 1 }]);
		expect(JSON.stringify(entries)).not.toContain('AAAA');
	});

	it('[TC-PDAUTO-375] every entry has an id of its own, the same when the file is read again, whatever ids the lines claim', () => {
		const same = { uuid: '00000000-0000-4000-8000-000000000001' };
		const text = answer('one', same) + answer('two', same) + call('toolu_same_1', {}) + call('toolu_same_1', {}) + answer('three', { uuid: 'n3' });
		const ids = readConversation(text).entries.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(5);
		expect(readConversation(file).entries.map((entry) => entry.id)).toEqual(readConversation(file + answer('more')).entries.slice(0, -1).map((entry) => entry.id));
		const later = file.slice(file.indexOf('\n') + 1);
		expect(readConversation(later).entries.map((entry) => entry.id)).toEqual(readConversation(file).entries.map((entry) => entry.id));
	});

	it('[TC-PDAUTO-375] nothing a line can hold makes the reader throw', () => {
		const odd = [null, 1, 'x', [], {}, [null, 1, 'x', {}, { type: 7 }, { type: 'text' }, { type: 'tool_use' }, { type: 'tool_result', content: 5 }]];
		const text = odd.flatMap((content) => [user(content), ai(content), line({ type: 'user', message: content }), line({ type: 'assistant', message: content, timestamp: 5, uuid: {}, origin: 5 })]).join('');
		expect(readConversation(text).broken).toBe(0);
		expect(readConversation('')).toEqual({ entries: [], startMissing: false, broken: 0, unknown: 0 });
		expect(readConversation([])).toEqual({ entries: [], startMissing: false, broken: 0, unknown: 0 });
	});
});

describe('[TC-PDAUTO-376] the places a step names', () => {
	const [one, two] = ['/home/dev/.claude/projects/a/1.jsonl', '/home/dev/.claude/projects/a/2.jsonl'];

	it('[TC-PDAUTO-376] its own and those of its earlier attempts, by the numbers the page counts with', () => {
		const output = { earlierAttempts: 4, previousAttempts: [{ transcriptPath: one }, { exitCode: 75 }, { transcriptPath: two }], transcriptPath: two };
		expect(conversationPlaces({ nodeType: 'host.exec', output })).toEqual([
			{ attempt: 5, current: false, path: one },
			{ attempt: 7, current: false, path: two },
			{ attempt: 8, current: true, path: two },
		]);
		expect(conversationPlaces({ nodeType: 'agent.start', output: { transcriptPath: one } })).toEqual([{ attempt: 1, current: true, path: one }]);
	});

	it('[TC-PDAUTO-384] each attempt of an agent.run has a conversation of its own', () => {
		const output = { previousAttempts: [{ transcriptPath: '~/.claude/projects/a/1.jsonl' }, { code: 'AGENT_RUN_LOST' }], transcriptPath: '~/.claude/projects/a/2.jsonl' };
		expect(conversationPlaces({ nodeType: 'agent.run', output })).toEqual([
			{ attempt: 1, current: false, path: '~/.claude/projects/a/1.jsonl' },
			{ attempt: 3, current: true, path: '~/.claude/projects/a/2.jsonl' },
		]);
	});

	it('[TC-PDAUTO-376] a key of that name in what another kind of step holds is no place', () => {
		for (const nodeType of ['http.request', 'agent.judge', 'approval', 'workflow.call']) expect(conversationPlaces({ nodeType, output: { transcriptPath: one } })).toEqual([]);
		expect(conversationPlaces({ nodeType: 'host.exec', output: null })).toEqual([]);
		expect(conversationPlaces({ nodeType: 'host.exec', output: { transcriptPath: 5, previousAttempts: 'x' } })).toEqual([]);
	});
});
