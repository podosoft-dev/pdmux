/**
 * The same consent that lets the agent accept the CLI's bypass warning (`allowBypass`) lets it
 * accept the CLI's question about trusting the folder a start named. The request carries the
 * consent, the result says whether the agent pressed accept, and the Claude profile carries
 * the dialog with the folder in a group called `path`. All of it is additive.
 */
import { describe, expect, it } from 'vitest';
import { AI_PROFILES, agentDispatchSchema, aiProfileDialogSchema, aiProfileSchema, dispatchResultSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

// The question's text as Claude Code 2.1.346 drew it at 100 columns (2026-12-14), rows joined
// with one space the way the agent joins them.
const trust = (folder: string): string =>
	`Accessing workspace: ${folder} ` +
	'Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). ' +
	"If not, take a moment to review what's in this folder first. " +
	"Claude Code'll be able to read, edit, and execute files here. " +
	'Security guide';

describe('[TC-PDPROTO-029] accepting a CLI folder-trust question in the contract', () => {
	it('[TC-PDPROTO-029] defaults the consent and the answer to false, and parses the frames an older side sends', () => {
		const start = agentDispatchSchema.parse({ commandId, backend: 'tmux', tmuxId: '$3', action: 'start', program: 'claude', permissionMode: 'planBypass', cwd: '/work/a' });
		expect(start.acceptFolderTrust).toBe(false);
		expect(agentDispatchSchema.parse({ commandId, backend: 'tmux', action: 'start', acceptFolderTrust: true }).acceptFolderTrust).toBe(true);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'start', acceptFolderTrust: 1 }).success).toBe(false);
		expect(dispatchResultSchema.parse({ commandId, code: 'START_WAITING' }).folderTrustAccepted).toBe(false);
		expect(dispatchResultSchema.parse({ commandId, code: 'ok', folderTrustAccepted: true }).folderTrustAccepted).toBe(true);
		expect(agentDispatchSchema.omit({ acceptFolderTrust: true }).parse({ ...start, acceptFolderTrust: true })).not.toHaveProperty('acceptFolderTrust');
		expect(dispatchResultSchema.omit({ folderTrustAccepted: true }).parse({ commandId, code: 'ok', folderTrustAccepted: true })).not.toHaveProperty('folderTrustAccepted');
		expect(aiProfileSchema.parse({ id: 'x' })).not.toHaveProperty('folderTrust');
	});

	it('[TC-PDPROTO-029] gives the claude profile the question, with the folder it names and the option chosen by what it says', () => {
		const dialog = aiProfileDialogSchema.parse(AI_PROFILES.find((profile) => profile.id === 'claude')?.folderTrust);
		// The agent runs these as RE2; a `(?<path>…)` group reads the same in both.
		const read = (pattern: string, text: string): RegExpExecArray | null => new RegExp(`^(?:${pattern})$`, 'u').exec(text);
		expect(read(dialog.text, trust('/home/me/work/issue 42'))?.groups?.path).toBe('/home/me/work/issue 42');
		expect(read(dialog.text, trust('relative/folder'))).toBeNull();
		expect(read(dialog.text, trust('/a').replace('one you trust?', 'one you know?'))).toBeNull();
		expect(read(dialog.text, `${trust('/a')} More text.`)).toBeNull();
		// Claude Code 2.1.347 adds one sentence before the guide; that form is read too, and only that sentence.
		const added = 'Files here can run code and change settings without asking.';
		expect(read(dialog.text, trust('/a').replace('Security guide', `${added} Security guide`))?.groups?.path).toBe('/a');
		expect(read(dialog.text, trust('/a').replace('Security guide', 'Files here can run code without asking. Security guide'))).toBeNull();
		expect(read(dialog.text, trust('/a').replace('Security guide', `${added} ${added} Security guide`))).toBeNull();
		expect(dialog.options.map((option) => read(dialog.accept, option.replace(/^\^|\$$/g, '')) !== null)).toEqual([false, true]);
		expect(read(dialog.accept, 'Yes, I accept')).toBeNull();
		// The warning's dialog does not read as this one, nor this one as the warning.
		const warning = AI_PROFILES.find((profile) => profile.id === 'claude')?.bypassWarning;
		expect(read(warning?.text ?? '', trust('/a'))).toBeNull();
		expect(AI_PROFILES.filter((profile) => profile.folderTrust).map((profile) => profile.id)).toEqual(['claude']);
	});
});
