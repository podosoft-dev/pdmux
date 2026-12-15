/**
 * What a start reports about the start questions it judged: the folder it judged for the
 * folder-trust question (`folderTrustFolder`), why it left it to a person when the declares words
 * do not say it (`folderTrustWhy`), and, in a dry run (`judgeStartQuestions`), whether a start with
 * the consent would accept the bypass warning (`bypassWarningWouldAccept`).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FOLDER_TRUST_WHY, agentDispatchSchema, dispatchResultSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

interface Row {
	name: string;
	folder: string;
	agent: boolean;
	server: boolean;
}

// The same table the agent's test reads (`reportableFolder`).
const table = JSON.parse(readFileSync(new URL('../../../agent/internal/agent/testdata/folder-trust-folder-values.json', import.meta.url), 'utf8')) as { rows: Row[] };
const taken = (folder: string): boolean => dispatchResultSchema.safeParse({ commandId, code: 'ok', folderTrustFolder: folder }).success;

describe('[TC-PDPROTO-049] a reported folder is absolute, at most 1024 bytes, and holds no control or format character', () => {
	it('[TC-PDPROTO-049] takes every folder the agent reports, and refuses the rest of the table as it says', () => {
		expect(table.rows.length).toBeGreaterThan(20);
		for (const row of table.rows) {
			expect([row.name, taken(row.folder)]).toEqual([row.name, row.server]);
			if (row.agent) expect([row.name, 'the agent reports it', row.server]).toEqual([row.name, 'the agent reports it', true]);
		}
		expect(dispatchResultSchema.parse({ commandId, code: 'ok' })).not.toHaveProperty('folderTrustFolder');
	});

	it('[TC-PDPROTO-049] refuses every control and format character the runtime knows, wherever it stands', () => {
		const refusedEverywhere: string[] = [];
		for (let point = 0; point <= 0x10ffff; point += 1) {
			if (point >= 0xd800 && point <= 0xdfff) continue;
			const char = String.fromCodePoint(point);
			if (!/[\p{Cc}\p{Cf}]/u.test(char)) continue;
			if (taken(`/home/dev/a${char}b`) || taken(`/home/dev/ab${char}`)) refusedEverywhere.push(point.toString(16));
		}
		expect(refusedEverywhere).toEqual([]);
	});
});

describe('[TC-PDPROTO-050] why a start left the folder question to a person is one closed-shape word', () => {
	it('[TC-PDPROTO-050] names the known words, takes a newer word of the same shape, and refuses any other', () => {
		expect(FOLDER_TRUST_WHY).toEqual(['home', 'below', 'shared', 'unlooked']);
		for (const why of [...FOLDER_TRUST_WHY, 'not-yet-known', `a${'b'.repeat(31)}`]) {
			expect([why, dispatchResultSchema.safeParse({ commandId, code: 'START_WAITING', folderTrustWhy: why }).success]).toEqual([why, true]);
		}
		for (const why of ['', 'Home', 'home folder', 'under_it', '-below', 'x1', `a${'b'.repeat(32)}`, 'home‮']) {
			expect([why, dispatchResultSchema.safeParse({ commandId, code: 'START_WAITING', folderTrustWhy: why }).success]).toEqual([why, false]);
		}
		expect(dispatchResultSchema.parse({ commandId, code: 'ok' })).not.toHaveProperty('folderTrustWhy');
	});
});

describe('[TC-PDPROTO-051] a dry run asks the agent to judge the start questions and press nothing', () => {
	it('[TC-PDPROTO-051] is off unless asked, and the would-accept answer is absent unless given', () => {
		const start = { commandId, backend: 'tmux', tmuxId: '$3', action: 'start', program: 'claude', permissionMode: 'bypass' };
		expect(agentDispatchSchema.parse(start)).toMatchObject({ judgeStartQuestions: false, acceptFolderTrust: false, acceptBypassWarning: false });
		expect(agentDispatchSchema.parse({ ...start, judgeStartQuestions: true }).judgeStartQuestions).toBe(true);
		expect(agentDispatchSchema.safeParse({ ...start, judgeStartQuestions: 'yes' }).success).toBe(false);
		expect(dispatchResultSchema.parse({ commandId, code: 'START_WAITING' })).not.toHaveProperty('bypassWarningWouldAccept');
		expect(dispatchResultSchema.parse({ commandId, code: 'START_WAITING', bypassWarningWouldAccept: true }).bypassWarningWouldAccept).toBe(true);
	});
});

describe('[TC-PDPROTO-052] an older server reads a newer result, and a newer server an older one', () => {
	it('[TC-PDPROTO-052] a result without the new fields parses as before, and one with them keeps the rest', () => {
		const older = { commandId, code: 'START_WAITING', message: 'asking', folderTrustAccepted: false, folderTrustDeclares: ['settings'] };
		expect(dispatchResultSchema.parse(older)).toEqual({ ...older, lines: [], bypassWarningAccepted: false });
		const newer = { ...older, folderTrustFolder: '/home/dev/work', folderTrustWhy: 'below', bypassWarningWouldAccept: true };
		expect(dispatchResultSchema.parse(newer)).toEqual({ ...newer, lines: [], bypassWarningAccepted: false });
	});
});

describe('[TC-PDPROTO-053] the generated schema the agent embeds carries the new fields with their bounds', () => {
	it('[TC-PDPROTO-053] states the folder pattern and length, the why shape, and the judge default', () => {
		const schema = JSON.parse(readFileSync(new URL('../schema/protocol.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, { properties: Record<string, Record<string, unknown>>; required?: string[] }> };
		const result = schema.$defs.dispatchResult;
		const dispatch = schema.$defs.agentDispatch;
		expect(result?.properties.folderTrustFolder).toMatchObject({ type: 'string', minLength: 1, maxLength: 1024, pattern: '^\\/[^\\x00-\\x1f\\x7f-\\x9f]*$' });
		expect(result?.properties.folderTrustWhy).toMatchObject({ type: 'string', pattern: '^[a-z][a-z-]{0,31}$' });
		expect(result?.properties.bypassWarningWouldAccept).toMatchObject({ type: 'boolean' });
		expect(result?.required ?? []).not.toContain('folderTrustFolder');
		expect(dispatch?.properties.judgeStartQuestions).toMatchObject({ type: 'boolean', default: false });
	});
});
