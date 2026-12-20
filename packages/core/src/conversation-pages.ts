/**
 * The parts of one conversation that were read apart, put together again: its newest part, which is read again while the conversation
 * goes on, and the earlier ones a person turned back to.
 *
 * ⚠ THE FILE ONLY GROWS, AND THE NEWEST PART MOVES ON WITH IT. What it no longer holds was read and is kept here. Where a place in
 * the file has another content than before, the file is another one: nothing read before belongs to it, and reading starts again.
 */
import type { ConversationEntry, ConversationPart, ConversationTool } from './ai-conversation.js';

interface PartRead extends ConversationPart {
	/** What is between this part and the next one was not read yet. */
	torn: boolean;
}

/** What was read, in the order of the file; the last one is the newest part. */
export type ConversationPages = readonly PartRead[];

/** A part without the entries the one after it has as well. */
function upTo(part: PartRead, next: ConversationPart): PartRead {
	const again = new Set(next.entries.map((entry) => entry.id));
	const cut = part.entries.findIndex((entry) => again.has(entry.id));
	if (cut === -1) return { ...part, torn: true };
	// Where in a part its skipped lines were is not known: what the next one counts is not counted twice.
	return { ...part, entries: part.entries.slice(0, cut), broken: Math.max(0, part.broken - next.broken), unknown: Math.max(0, part.unknown - next.unknown), torn: false };
}

/** The pages with the newest part as it is now; null where the file is not the one they were read from. */
export function withNewestPart(pages: ConversationPages, next: ConversationPart): ConversationPages | null {
	const newest = pages.at(-1);
	const read = { ...next, torn: false };
	if (!newest) return [read];
	if (next.from < newest.from) return null;
	if (next.from > newest.from) return [...pages.slice(0, -1), upTo(newest, next), read];
	const same = newest.entries.every((entry, index) => entry.id === next.entries[index]?.id);
	return same ? [...pages.slice(0, -1), read] : null;
}

/** The pages with the part that ends at `before`; null where the file is not the one they were read from. */
export function withEarlierPart(pages: ConversationPages, before: number, part: ConversationPart): ConversationPages | null {
	const index = pages.findIndex((page) => page.from === before);
	// The page it was asked for is gone: reading started again meanwhile.
	if (index === -1) return pages;
	const read = { ...part, torn: false };
	const previous = pages[index - 1];
	if (!previous) return [read, ...pages.slice(index)];
	const held = upTo(previous, part);
	if (!held.torn || part.from > previous.from) return [...pages.slice(0, index - 1), held, read, ...pages.slice(index)];
	// It goes back further than the page before it and has none of its entries.
	if (previous.entries.length > 0) return null;
	return withEarlierPart([...pages.slice(0, index - 1), ...pages.slice(index)], before, part);
}

/** Where the part ends that is missing between two pages, to be asked for; null where they are whole. */
export function missingBefore(pages: ConversationPages): number | null {
	for (let index = pages.length - 1; index > 0; index--) if (pages[index - 1]!.torn) return pages[index]!.from;
	return null;
}

/** A result whose call is not in the part it was read with. */
const callIsEarlier = (entry: ConversationEntry): entry is ConversationTool & { call: string } => entry.kind === 'tool' && entry.name === null && entry.result !== null && entry.call !== null;

/** The pages as one conversation: a tool is one entry also where its call and its result were read apart. */
export function conversationOf(pages: ConversationPages): ConversationPart {
	const entries: ConversationEntry[] = [];
	/** Where each call is in `entries`. */
	const calls = new Map<string, number>();
	for (const [index, page] of pages.entries()) {
		for (const entry of page.entries) {
			const place = callIsEarlier(entry) ? calls.get(entry.call) : undefined;
			const tool = place === undefined ? undefined : (entries[place] as ConversationTool);
			if (tool && callIsEarlier(entry) && (tool.result === null || tool.result === entry.result)) {
				entries[place!] = { ...tool, result: entry.result, resultCut: entry.resultCut, others: entry.others, failed: entry.failed };
				continue;
			}
			if (entry.kind === 'tool' && entry.call !== null) calls.set(entry.call, entries.length);
			entries.push(entry);
		}
		if (page.torn) entries.push({ kind: 'gap', id: `torn@${pages[index + 1]?.from ?? ''}` });
	}
	const from = pages[0]?.from ?? 0;
	const sum = (key: 'broken' | 'unknown'): number => pages.reduce((all, page) => all + page[key], 0);
	return { entries, startMissing: from > 0, broken: sum('broken'), unknown: sum('unknown'), from };
}
