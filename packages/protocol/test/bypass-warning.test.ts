/**
 * A workflow whose owner allowed a mode that asks before nothing (`allowBypass`) may have the
 * agent accept the CLI's own first-time warning about that mode. The request carries the
 * consent, the result says whether the agent pressed accept, and the Claude profile carries
 * the dialog, matched whole. All of it is additive: an older agent or server parses the
 * frames it always did.
 */
import { describe, expect, it } from 'vitest';
import { AI_PROFILES, agentDispatchSchema, aiProfileDialogSchema, aiProfileSchema, dispatchResultSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';

// The warning's text as Claude Code 2.1.346 drew it at 160 columns (2026-12-14), rows joined
// with one space the way the agent joins them.
const WARNING =
	'WARNING: Claude Code running in Bypass Permissions mode ' +
	'In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands. ' +
	'This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged. ' +
	'By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode. ' +
	'https://code.claude.com/docs/en/security';

describe('[TC-PDPROTO-027] accepting a CLI bypass warning in the contract', () => {
	it('[TC-PDPROTO-027] defaults the consent and the answer to false, and parses the frames an older side sends', () => {
		const start = agentDispatchSchema.parse({ commandId, backend: 'tmux', tmuxId: '$3', action: 'start', program: 'claude', permissionMode: 'bypass' });
		expect(start.acceptBypassWarning).toBe(false);
		expect(agentDispatchSchema.parse({ commandId, backend: 'tmux', action: 'start', acceptBypassWarning: true }).acceptBypassWarning).toBe(true);
		expect(agentDispatchSchema.safeParse({ commandId, backend: 'tmux', action: 'start', acceptBypassWarning: 'yes' }).success).toBe(false);
		expect(dispatchResultSchema.parse({ commandId, code: 'START_WAITING' }).bypassWarningAccepted).toBe(false);
		expect(dispatchResultSchema.parse({ commandId, code: 'ok', bypassWarningAccepted: true }).bypassWarningAccepted).toBe(true);
		// A side built before the fields parses with the schema minus them, and zod strips the key.
		const olderAgent = agentDispatchSchema.omit({ acceptBypassWarning: true }).parse({ ...start, acceptBypassWarning: true });
		expect(olderAgent).not.toHaveProperty('acceptBypassWarning');
		const olderServer = dispatchResultSchema.omit({ bypassWarningAccepted: true }).parse({ commandId, code: 'ok', bypassWarningAccepted: true });
		expect(olderServer).not.toHaveProperty('bypassWarningAccepted');
		expect(aiProfileSchema.parse({ id: 'x' })).not.toHaveProperty('bypassWarning');
	});

	it('[TC-PDPROTO-027] gives the claude profile the warning, choosing the option by what it says', () => {
		const dialog = aiProfileDialogSchema.parse(AI_PROFILES.find((profile) => profile.id === 'claude')?.bypassWarning);
		// The agent runs these as RE2; these use nothing JavaScript reads differently.
		const whole = (pattern: string, text: string): boolean => new RegExp(`^(?:${pattern})$`, 'u').test(text);
		expect(whole(dialog.text, WARNING)).toBe(true);
		expect(whole(dialog.text, WARNING.replace('accept all responsibility', 'accept no responsibility'))).toBe(false);
		expect(whole(dialog.text, `${WARNING} More text.`)).toBe(false);
		expect(dialog.options.filter((option) => whole(option, 'Yes, I accept'))).toHaveLength(1);
		expect(dialog.options.map((option) => whole(dialog.accept, option.replace(/^\^|\$$/g, '')))).toEqual([false, true]);
		expect(whole(dialog.accept, 'Yes, I trust this folder')).toBe(false);
		expect(whole(dialog.top, '─'.repeat(50))).toBe(true);
		expect(whole(dialog.footer, 'enter to confirm · esc to cancel')).toBe(true);
		// No other built-in profile answers a warning.
		expect(AI_PROFILES.filter((profile) => profile.bypassWarning).map((profile) => profile.id)).toEqual(['claude']);
	});

	it('[TC-PDPROTO-027] refuses a dialog the agent could not match whole', () => {
		const dialog = { top: '^─+$', text: '^a$', options: ['^No$', '^Yes$'], accept: '^Yes$', cursor: '❯', footer: '^x$' };
		expect(aiProfileDialogSchema.safeParse(dialog).success).toBe(true);
		expect(aiProfileDialogSchema.safeParse({ ...dialog, options: ['^Yes$'] }).success).toBe(false);
		expect(aiProfileDialogSchema.safeParse({ ...dialog, cursor: '' }).success).toBe(false);
		expect(aiProfileDialogSchema.safeParse({ ...dialog, accept: undefined }).success).toBe(false);
	});
});
