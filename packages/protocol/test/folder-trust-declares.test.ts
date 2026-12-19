/**
 * Why a start left the folder-trust question to a person travels in its result
 * (`folderTrustDeclares`). The Claude profile accepts only the plain question (`text`), the key
 * every agent reads, and names what any other wording loads with patterns under `declares`, a
 * key an older agent ignores and that never accepts anything.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AI_PROFILES, FOLDER_TRUST_DECLARES, aiProfileDialogSchema, aiProfileSchema, dispatchResultSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

interface Case {
	screen: string;
	text: string;
	accepts: boolean;
	path?: string;
	/** The folder, where the question never says what trusting it loads. */
	pathOnly?: string;
	declares: string[];
}

// The same file the agent's test reads, with each question's rows joined as the agent joins them.
const table = JSON.parse(readFileSync(new URL('../../../agent/internal/activity/testdata/folder-trust-patterns.json', import.meta.url), 'utf8')) as { cases: Case[] };

describe('[TC-PDPROTO-043] the start result says why the folder-trust question was left to a person', () => {
	it('[TC-PDPROTO-043] is a list beside folderTrustAccepted, empty by default, open strings on the wire', () => {
		expect(FOLDER_TRUST_DECLARES).toEqual(['settings', 'hooks', 'mcp']);
		expect(dispatchResultSchema.parse({ commandId, code: 'ok' }).folderTrustDeclares).toEqual([]);
		expect(dispatchResultSchema.parse({ commandId, code: 'START_WAITING', folderTrustDeclares: ['settings', 'hooks', 'mcp'] })).toMatchObject({ folderTrustAccepted: false, folderTrustDeclares: ['settings', 'hooks', 'mcp'] });
		// A word a newer agent adds is carried, not a reason to reject the frame; the server keeps the known ones.
		expect(dispatchResultSchema.parse({ commandId, code: 'ok', folderTrustDeclares: ['skills'] }).folderTrustDeclares).toEqual(['skills']);
		for (const declares of [['x'.repeat(33)], [''], Array.from({ length: 9 }, () => 'hooks'), 'hooks']) {
			expect(dispatchResultSchema.safeParse({ commandId, code: 'ok', folderTrustDeclares: declares }).success).toBe(false);
		}
		// A server before the field drops it.
		expect(dispatchResultSchema.omit({ folderTrustDeclares: true }).parse({ commandId, code: 'ok', folderTrustDeclares: ['hooks'] })).not.toHaveProperty('folderTrustDeclares');
	});
});

describe('[TC-PDPROTO-045] the folder-trust question is accepted only as the plain question', () => {
	const claude = AI_PROFILES.find((profile) => profile.id === 'claude');
	const dialog = aiProfileDialogSchema.parse(claude?.folderTrust);
	// The agent runs `text` as RE2 over the joined rows, whole, and searches each `declares`
	// pattern in them; named groups and these patterns read the same in both engines.
	const whole = (pattern: string, text: string): RegExpExecArray | null => new RegExp(`^(?:${pattern})$`, 'u').exec(text);
	const declared = (text: string): string[] =>
		FOLDER_TRUST_DECLARES.filter((word) => {
			const pattern = dialog.declares?.[word];
			return pattern !== undefined && new RegExp(pattern, 'u').test(text);
		});

	it('[TC-PDPROTO-045] reads every recorded question the way the agent does', () => {
		expect(table.cases.map((entry) => entry.screen)).toHaveLength(17);
		// The plain question as Claude Code 2.1.346 and 2.1.347 draw it, and the one 2.1.353 asks
		// about every folder, with and without the address of its link: the only forms accepted.
		expect(table.cases.filter((entry) => entry.accepts).map((entry) => entry.screen)).toEqual([
			'cl-folder-trust',
			'cl347-folder-trust',
			'cl353-folder-trust',
			'cl353-folder-trust-url',
		]);
		for (const entry of table.cases) {
			const accepted = whole(dialog.text, entry.text);
			expect([entry.screen, accepted !== null, accepted?.groups?.path, accepted?.groups?.pathOnly, declared(entry.text)]).toEqual([entry.screen, entry.accepts, entry.path, entry.pathOnly, entry.declares]);
		}
	});

	it('[TC-PDPROTO-045] accepts no wording that names something to load, one no CLI has drawn yet included', () => {
		for (const plain of table.cases.filter((entry) => entry.accepts).map((entry) => entry.text)) {
			for (const loads of ['Trusting this folder loads .claude/agents.', 'Trusting this folder loads nothing.', 'Plugins: lab.']) {
				expect([loads, whole(dialog.text, plain.replace(/ (Security guide|Learn more)/, ` ${loads} $1`))]).toEqual([loads, null]);
			}
		}
	});
});

describe('[TC-PDPROTO-046] an agent that does not know `declares` reads only the plain question', () => {
	const claude = AI_PROFILES.find((profile) => profile.id === 'claude');

	it('[TC-PDPROTO-046] the keys an older agent reads accept the plain question and nothing else', () => {
		// What an agent before 0.1.49 decodes: the dialog without `declares`.
		const older = aiProfileDialogSchema.omit({ declares: true }).parse(claude?.folderTrust);
		expect(older).not.toHaveProperty('declares');
		for (const entry of table.cases) {
			expect([entry.screen, new RegExp(`^(?:${older.text})$`, 'u').test(entry.text)]).toEqual([entry.screen, entry.accepts]);
		}
	});

	it('[TC-PDPROTO-046] `declares` is optional, names only the closed list, and only the folder-trust question has it', () => {
		const dialog = aiProfileDialogSchema.parse(claude?.folderTrust);
		expect(Object.keys(dialog.declares ?? {}).sort()).toEqual([...FOLDER_TRUST_DECLARES].sort());
		expect(aiProfileDialogSchema.parse({ ...dialog, declares: undefined }).declares).toBeUndefined();
		expect(aiProfileSchema.parse({ id: 'x', folderTrust: { ...dialog, declares: { hooks: 'x', skills: 'y' } } }).folderTrust?.declares).toEqual({ hooks: 'x' });
		expect(aiProfileDialogSchema.safeParse({ ...dialog, declares: { hooks: '' } }).success).toBe(false);
		expect(claude?.bypassWarning).not.toHaveProperty('declares');
		expect(claude?.folderTrust).not.toHaveProperty('neverAccept');
	});
});
