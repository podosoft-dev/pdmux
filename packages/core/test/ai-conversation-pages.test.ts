import { describe, expect, it } from 'vitest';

import {
	CONVERSATION_ENTRIES_MAX,
	CONVERSATION_TEXT_MAX,
	CONVERSATION_TOTAL_MAX,
	conversationOf,
	missingBefore,
	readConversation,
	readConversationPart,
	withEarlierPart,
	withNewestPart,
	type ConversationEntry,
	type ConversationPages,
	type ConversationPart,
} from '../src/index.js';

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
let serial = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`;
const answer = (text: string, over: Record<string, unknown> = {}): string => line({ type: 'assistant', uuid: uuid(), message: { role: 'assistant', content: [{ type: 'text', text }] }, ...over });
const call = (id: string, command: string): string => line({ type: 'assistant', uuid: uuid(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const result = (id: string, content: string): string => line({ type: 'user', uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const brief = (entry: ConversationEntry): string => {
	if (entry.kind === 'gap') return entry.longLine ? 'long line' : 'gap';
	return entry.kind === 'tool' ? `${entry.name}(${entry.input}) -> ${entry.result}` : entry.text;
};
const briefs = (entries: readonly ConversationEntry[]): string[] => entries.map(brief);

/** What the server does: the window that ends at `before`, or at the end of the file. */
function partOf(file: Uint8Array, window: number, before?: number): ConversationPart {
	const end = before ?? file.length;
	const at = Math.max(0, end - window);
	return readConversationPart(file.subarray(at, end), { at, earlier: before !== undefined });
}

/** Every part of a file, from its end to its start, each asked for with the `from` of the one after it. */
function turnedBack(file: Uint8Array, window: number): ConversationPart[] {
	const parts = [partOf(file, window)];
	while (parts[0]!.from > 0) {
		const part = partOf(file, window, parts[0]!.from);
		expect(part.from).toBeLessThan(parts[0]!.from);
		parts.unshift(part);
	}
	return parts;
}

const pagesOf = (parts: readonly ConversationPart[]): ConversationPages => parts.slice(0, -1).reduceRight<ConversationPages>((pages, part) => withEarlierPart(pages, pages[0]!.from, part)!, withNewestPart([], parts.at(-1)!)!);

/** Lines of every kind and length, in scripts of one to four bytes a character; no two files have an id in common. */
function mixed(count: number): string {
	const own = `toolu_${String(++serial).padStart(6, '0')}`;
	const words = ['plain words', '한국어 문장입니다', '🚀🧪', 'é', '👨‍👩‍👧 가족'];
	return Array.from({ length: count }, (_, index) => {
		const text = `${index} ${words[index % words.length]!.repeat((index * 7) % 13)}`;
		if (index % 11 === 3) return '{"type":"assistant","mess\n';
		if (index % 13 === 5) return line({ type: 'new-kind', text });
		if (index % 7 === 2) return line({ type: 'attachment', text });
		if (index % 5 === 1) return call(`${own}_${index}`, text);
		// The result of a call that is five lines before it.
		if (index % 5 === 0 && index > 5) return result(`${own}_${index - 4}`, text);
		return index % 17 === 0 ? `${answer(text)}\n` : answer(text);
	}).join('');
}

describe('[TC-PDAUTO-511] the parts of a long conversation are the whole of it', () => {
	const text = mixed(160);
	const file = bytesOf(text);
	const whole = readConversation(text);

	it.each([...Array.from({ length: 40 }, (_, index) => 700 + index), 1_024, 4_096, 9_999])('[TC-PDAUTO-511] read in windows of %i bytes: nothing missing, nothing twice', (window) => {
		const parts = turnedBack(file, window);
		expect(parts.length).toBeGreaterThan(1);
		const joined = conversationOf(pagesOf(parts));
		expect(briefs(joined.entries)).toEqual(briefs(whole.entries));
		expect(joined).toMatchObject({ startMissing: false, from: 0, broken: whole.broken, unknown: whole.unknown });
		const ids = parts.flatMap((part) => part.entries.map((entry) => entry.id));
		expect(new Set(ids).size).toBe(ids.length);
		// Each part but the first says that there is more before it.
		expect(parts.map((part) => part.startMissing)).toEqual(parts.map((_, index) => index > 0));
	});

	it('[TC-PDAUTO-511] the file holds a place where each byte of a character is cut', () => {
		// What the windows above are for: a cut inside 한 (three bytes) and inside 🚀 (four) leaves the parts as they are.
		const said = answer('한🚀');
		const start = bytesOf(said.slice(0, said.indexOf('한'))).length;
		const two = bytesOf(answer('first') + said + answer('last'));
		const first = two.length - bytesOf(answer('last')).length - bytesOf(said).length;
		for (let cut = first + 1; cut <= first + start + 7; cut++) {
			const newest = partOf(two, two.length - cut);
			expect([cut, briefs(newest.entries), newest.broken]).toEqual([cut, ['last'], 0]);
			expect([cut, briefs(partOf(two, two.length, newest.from).entries)]).toEqual([cut, ['first', '한🚀']]);
		}
		// Between two lines the cut leaves nothing out, so the part begins there.
		expect(partOf(two, two.length - first)).toMatchObject({ from: first, startMissing: true });
	});

	it('[TC-PDAUTO-511] what the number of entries leaves out comes with the next part', () => {
		const long = bytesOf(Array.from({ length: CONVERSATION_ENTRIES_MAX * 2 + 30 }, (_, index) => answer(`글 ${index} 🚀`)).join(''));
		const parts = turnedBack(long, long.length);
		expect(parts.map((part) => part.entries.length)).toEqual([30, CONVERSATION_ENTRIES_MAX, CONVERSATION_ENTRIES_MAX]);
		expect(briefs(conversationOf(pagesOf(parts)).entries)).toEqual(Array.from({ length: CONVERSATION_ENTRIES_MAX * 2 + 30 }, (_, index) => `글 ${index} 🚀`));
	});

	it('[TC-PDAUTO-511] what the characters in all leave out comes with the next part', () => {
		const count = CONVERSATION_TOTAL_MAX / CONVERSATION_TEXT_MAX + 10;
		const long = bytesOf(Array.from({ length: count }, (_, index) => answer(String(index).padEnd(CONVERSATION_TEXT_MAX, 'x'))).join(''));
		const parts = turnedBack(long, long.length);
		expect(parts.map((part) => part.entries.length)).toEqual([10, count - 10]);
		expect(conversationOf(pagesOf(parts)).entries.map((entry) => Number.parseInt(brief(entry), 10))).toEqual(Array.from({ length: count }, (_, index) => index));
	});

	it('[TC-PDAUTO-511] a result whose call does not fit is kept for the call in the next part', () => {
		const filler = Array.from({ length: CONVERSATION_ENTRIES_MAX - 1 }, (_, index) => answer(`f${index}`)).join('');
		const long = bytesOf(call('toolu_a', 'make') + filler + result('toolu_a', 'built') + answer('last'));
		const [older, newer] = turnedBack(long, long.length) as [ConversationPart, ConversationPart];
		// Alone it stands without a name, and says whose result it is.
		expect(newer.entries.find((entry) => entry.kind === 'tool')).toMatchObject({ name: null, call: 'toolu_a', result: 'built' });
		expect(older.entries[0]).toMatchObject({ name: 'Bash', call: 'toolu_a', result: null });
		const joined = conversationOf(pagesOf([older, newer])).entries;
		expect(joined[0]).toMatchObject({ name: 'Bash', input: 'make', result: 'built' });
		expect(joined.filter((entry) => entry.kind === 'tool')).toHaveLength(1);
	});

	it('[TC-PDAUTO-511] a line that is longer than a part is said to be left out, once, and what is before it is reached', () => {
		const window = 2_000;
		for (const length of [window, window * 2, window * 3 + 500]) {
			for (const after of ['', answer('after')]) {
				const long = bytesOf(answer('before') + answer('가'.repeat(length / 2)) + after);
				const read = turnedBack(long, window).flatMap((part) => part.entries);
				expect([length, briefs(read)]).toEqual([length, ['before', 'long line', ...(after ? ['after'] : [])]]);
			}
		}
		// One that is still being written is not: nobody knows yet how it ends.
		expect(readConversationPart(bytesOf('x'.repeat(50)), { at: 10, growing: true })).toEqual({ entries: [], startMissing: true, broken: 0, unknown: 0, from: 10 });
	});

	it('[TC-PDAUTO-511] one line that says more than an answer holds keeps its newest entries, and a gap for the rest', () => {
		const blocks = Array.from({ length: CONVERSATION_ENTRIES_MAX + 7 }, (_, index) => ({ type: 'text', text: `b${index}` }));
		const { entries } = partOf(bytesOf(answer('before') + line({ type: 'assistant', uuid: uuid(), message: { content: blocks } })), 1 << 20);
		expect(entries).toHaveLength(CONVERSATION_ENTRIES_MAX + 1);
		expect([briefs(entries)[0], briefs(entries)[1], briefs(entries).at(-1)]).toEqual(['gap', 'b7', `b${CONVERSATION_ENTRIES_MAX + 6}`]);
	});

	it('[TC-PDAUTO-511] an entry has the same id in every part that has it, also where lines claim one id', () => {
		const same = { uuid: '00000000-0000-4000-8000-00000000abcd' };
		const long = bytesOf(answer('one', same) + answer('two', same) + answer('three', same));
		const all = partOf(long, long.length).entries.map((entry) => entry.id);
		expect(new Set(all).size).toBe(3);
		const newest = partOf(long, Math.ceil(long.length / 2));
		expect(newest.entries.map((entry) => entry.id)).toEqual(all.slice(-newest.entries.length));
	});
});

describe('[TC-PDAUTO-511] the newest part goes on and takes no page away', () => {
	const window = 900;
	const text = mixed(60);
	const said = (pages: ConversationPages | null): string[] => briefs(conversationOf(pages!).entries);
	const whole = (file: string): string[] => briefs(readConversation(file).entries);

	it('[TC-PDAUTO-511] after each new line the pages are still the whole conversation', () => {
		let file = text;
		let pages = pagesOf(turnedBack(bytesOf(file), window));
		for (let index = 0; index < 40; index++) {
			file += index % 3 === 0 ? call(`toolu_n${index}`, '한국어 🚀') : index % 3 === 1 ? result(`toolu_n${index - 1}`, `결과 ${index}`) : answer(`new ${index}`);
			pages = withNewestPart(pages, partOf(bytesOf(file), window))!;
			expect(missingBefore(pages)).toBeNull();
			expect([index, said(pages)]).toEqual([index, whole(file)]);
		}
		expect(conversationOf(pages)).toMatchObject({ broken: readConversation(file).broken, unknown: readConversation(file).unknown });
	});

	it('[TC-PDAUTO-511] one that grew by more than a part leaves a gap that says so, until what is missing is read', () => {
		let pages = pagesOf(turnedBack(bytesOf(text), window));
		const file = text + Array.from({ length: 40 }, (_, index) => answer(`while nobody looked ${index}`)).join('');
		pages = withNewestPart(pages, partOf(bytesOf(file), window))!;
		expect(said(pages).filter((one) => one === 'gap')).toHaveLength(1);
		let asked = 0;
		for (let before = missingBefore(pages); before !== null; before = missingBefore(pages)) {
			pages = withEarlierPart(pages, before, partOf(bytesOf(file), window, before))!;
			asked += 1;
		}
		expect(asked).toBeGreaterThan(2);
		expect(said(pages)).toEqual(whole(file));
	});

	it('[TC-PDAUTO-512] a file that became shorter, or is another one, is told from one that grew', () => {
		const pages = pagesOf(turnedBack(bytesOf(text), window));
		expect(withNewestPart(pages, partOf(bytesOf(mixed(20)), window))).toBeNull();
		// Another one of the same length.
		expect(withNewestPart(pages, partOf(bytesOf(mixed(60)), window))).toBeNull();
		// Another one that is longer: the pages do not meet, and what is between them has nothing of what was read.
		const other = bytesOf(mixed(90));
		let next = withNewestPart(pages, partOf(other, window));
		for (let before = next && missingBefore(next); next && before; before = next && missingBefore(next)) next = withEarlierPart(next, before, partOf(other, window, before));
		expect(next).toBeNull();
	});

	it('[TC-PDAUTO-511] an answer for a page that is gone changes nothing', () => {
		const pages = pagesOf(turnedBack(bytesOf(text), window));
		expect(withEarlierPart(pages, 12_345_678, partOf(bytesOf(text), window))).toBe(pages);
	});
});
