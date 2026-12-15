/**
 * A session's activity names the AI CLI's current conversation (`conversation`): its id and
 * its transcript's path, as the CLI's hooks gave them. It is additive in both directions of a
 * version skew, and bounded so that nothing but an identifier and a path fits.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dispatchResultSchema, heartbeatSchema, muxActivitySchema, muxConversationSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';
const id = '42a96f94-adb9-43c7-a3d5-9a4d811e2940';
const transcript = `/home/u/.claude/projects/-work-proj/${id}.jsonl`;
const beat = (activity: Record<string, unknown>) => heartbeatSchema.parse({ ts: 1_784_000_000, sessions: [{ name: 'work', activity }] });

interface Value {
	value: string;
	agent: boolean;
	server: boolean;
	why: string;
}

// The same file the agent's test reads: the agent keeps exactly the values marked `agent`.
const table = JSON.parse(readFileSync(new URL('../../../agent/internal/activity/testdata/conversation-values.json', import.meta.url), 'utf8')) as {
	ids: Value[];
	transcripts: Value[];
};

describe('[TC-PDPROTO-039] the conversation is an optional part of the activity, in a heartbeat and in a dispatch result', () => {
	it('[TC-PDPROTO-039] is absent from an older agent, and kept with its id and path from a newer one', () => {
		expect(beat({ state: 'idle', source: 'hook' }).sessions[0]?.activity).not.toHaveProperty('conversation');
		expect(beat({ state: 'idle', source: 'hook', conversation: { id, transcript } }).sessions[0]?.activity?.conversation).toEqual({ id, transcript });
		expect(beat({ state: 'idle', source: 'hook', conversation: { id } }).sessions[0]?.activity?.conversation).toEqual({ id });
		const result = dispatchResultSchema.parse({ commandId, code: 'ok', activity: { state: 'idle', source: 'screen', conversation: { id, transcript } } });
		expect(result.activity?.conversation).toEqual({ id, transcript });
	});

	it('[TC-PDPROTO-039] carries nothing but the id and the path: a newer key is dropped, not refused', () => {
		expect(Object.keys(muxConversationSchema.shape).sort()).toEqual(['id', 'transcript']);
		expect(muxConversationSchema.parse({ id, transcript, title: 'what was said', messages: 3 })).toEqual({ id, transcript });
		expect(muxActivitySchema.safeParse({ state: 'idle', source: 'hook', conversation: {} }).success).toBe(false);
	});
});

describe('[TC-PDPROTO-040] the server takes every id and path the agent keeps, and refuses the rest of the table', () => {
	it('[TC-PDPROTO-040] ids: a letter or a digit first, then letters, digits, dots, underscores and hyphens, at most 128', () => {
		expect(table.ids.length).toBeGreaterThan(5);
		for (const entry of table.ids) {
			const taken = muxConversationSchema.safeParse({ id: entry.value }).success;
			expect([entry.why, taken]).toEqual([entry.why, entry.server]);
			if (entry.agent) expect([entry.why, taken]).toEqual([entry.why, true]);
		}
	});

	it('[TC-PDPROTO-040] paths: absolute, up to 1024 bytes with no control or format character, an emoji at the end included', () => {
		expect(table.transcripts.some((entry) => entry.agent && /\p{Extended_Pictographic}$/u.test(entry.value))).toBe(true);
		for (const entry of table.transcripts) {
			const taken = muxConversationSchema.safeParse({ id, transcript: entry.value }).success;
			expect([entry.why, taken]).toEqual([entry.why, entry.server]);
			if (entry.agent) expect([entry.why, taken]).toEqual([entry.why, true]);
		}
		expect(muxConversationSchema.safeParse({ id, transcript: `/${'a'.repeat(4096)}` }).success).toBe(false);
	});
});

describe('[TC-PDPROTO-047] a transcript path is absolute and holds no control or format character', () => {
	it('[TC-PDPROTO-047] refuses every control and format character this runtime knows, anywhere in the path', () => {
		const refused: number[] = [];
		for (let point = 0; point <= 0x10ffff; point++) {
			if (point >= 0xd800 && point <= 0xdfff) continue;
			const char = String.fromCodePoint(point);
			if (/[\p{Cc}\p{Cf}]/u.test(char)) refused.push(point);
		}
		// U+202E and U+2066 to U+2069 turn the text around them; U+200B and U+FEFF hide.
		expect(refused).toEqual(expect.arrayContaining([0x00, 0x1b, 0x7f, 0x85, 0x9f, 0x200b, 0x202e, 0x2066, 0x2069, 0xfeff, 0x061c, 0xe0041]));
		for (const point of refused) {
			const char = String.fromCodePoint(point);
			for (const path of [`/a/${char}b.jsonl`, `/a/b.jsonl${char}`]) {
				expect([point.toString(16), muxConversationSchema.safeParse({ id, transcript: path }).success]).toEqual([point.toString(16), false]);
			}
		}
	});

	it('[TC-PDPROTO-047] refuses a path that is not absolute, so none reads as an option', () => {
		for (const path of ['-rf', '--resume=x', 'relative/t.jsonl', 'C:\\Users\\t.jsonl', ' /a.jsonl']) {
			expect([path, muxConversationSchema.safeParse({ id, transcript: path }).success]).toEqual([path, false]);
		}
		expect(muxConversationSchema.safeParse({ id, transcript }).success).toBe(true);
	});
});

describe('[TC-PDPROTO-048] the conversations of a full heartbeat add at most 305,408 bytes', () => {
	it('[TC-PDPROTO-048] 256 sessions with the longest id and the longest path the schema takes', () => {
		const longestId = `a${'b'.repeat(127)}`;
		const longestPath = [4096, 2048, 1024].map((bytes) => `/${'a'.repeat(bytes - 1)}`).find((path) => muxConversationSchema.safeParse({ id: longestId, transcript: path }).success);
		expect(longestPath).toBeDefined();
		const sessions = (conversation?: Record<string, string>) =>
			Array.from({ length: 256 }, (_, i) => ({ name: `s${i}`, activity: { state: 'idle', source: 'hook', ...(conversation ? { conversation } : {}) } }));
		const without = JSON.stringify(heartbeatSchema.parse({ ts: 1_784_000_000, sessions: sessions() }));
		const withAll = JSON.stringify(heartbeatSchema.parse({ ts: 1_784_000_000, sessions: sessions({ id: longestId, transcript: longestPath ?? '' }) }));
		// 256 x (41 bytes of keys and quotes + a 128-byte id + a 1024-byte path). Before the path
		// was bounded to 1024 bytes it was 4096, and the same heartbeat grew by 1,091,840 bytes.
		expect(withAll.length - without.length).toBeLessThanOrEqual(305_408);
	});
});

describe('[TC-PDPROTO-054] a transcript path is clean: no empty, `.` or `..` part', () => {
	it('[TC-PDPROTO-054] refuses a path that names its file through a dot part or an empty one, and takes a clean one', () => {
		for (const path of ['/', '/a//b.jsonl', '/a/b.jsonl/', '/a/./b.jsonl', '/a/../b.jsonl', '/..', '/.', '/home/u/.claude/projects/../../../etc/passwd', '//a.jsonl', '/a/\u{1F600}/../b.jsonl']) {
			expect([path, muxConversationSchema.safeParse({ id, transcript: path }).success]).toEqual([path, false]);
		}
		for (const path of ['/a/b.jsonl', '/home/u/.claude/projects/-home-u-work/x.jsonl', '/a/..b/.c/b..jsonl', '/a/\u{1F600}/b.jsonl']) {
			expect([path, muxConversationSchema.safeParse({ id, transcript: path }).success]).toEqual([path, true]);
		}
	});
});

describe('[TC-PDPROTO-055] a transcript path is bounded as JSON writes it, so no character grows a heartbeat past 305,408 bytes', () => {
	it('[TC-PDPROTO-055] 256 sessions with the longest id and the longest path of each kind of character the schema takes', () => {
		const bytes = (text: string): number => new TextEncoder().encode(text).length;
		const longestId = `a${'b'.repeat(127)}`;
		const sessions = (conversation?: Record<string, string>) =>
			Array.from({ length: 256 }, (_, i) => ({ name: `s${i}`, activity: { state: 'idle', source: 'hook', ...(conversation ? { conversation } : {}) } }));
		const without = bytes(JSON.stringify(heartbeatSchema.parse({ ts: 1_784_000_000, sessions: sessions() })));
		const grown: Record<string, number> = {};
		// A `\` and a `"` take two bytes as JSON; `\u{AC00}` three as UTF-8, an emoji four.
		for (const char of ['a', '\\', '"', '<', '\u{AC00}', '\u{1F600}']) {
			let longest = '';
			for (let count = 1; count <= 1024; count++) {
				const path = `/${char.repeat(count)}`;
				if (!muxConversationSchema.safeParse({ id: longestId, transcript: path }).success) break;
				longest = path;
			}
			expect([char, longest.length > 1]).toEqual([char, true]);
			expect(bytes(JSON.stringify(longest)) - 2).toBeLessThanOrEqual(1024);
			grown[char] = bytes(JSON.stringify(heartbeatSchema.parse({ ts: 1_784_000_000, sessions: sessions({ id: longestId, transcript: longest }) }))) - without;
		}
		// 256 x (41 bytes of keys and quotes + a 128-byte id + at most 1024 bytes of path).
		// Counted raw, a path of 1023 backslashes passed and wrote 2,047 bytes: about 568 KB.
		for (const [char, size] of Object.entries(grown)) expect([char, size <= 305_408]).toEqual([char, true]);
		expect(Math.max(...Object.values(grown))).toBe(305_408);
		// The agent's socket takes a message of up to 16 MiB (Bun's default `maxPayloadLength`).
		expect(without + 305_408).toBeLessThan(16 * 1024 * 1024);
	});
});

