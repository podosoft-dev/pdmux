import { hookReadings } from './hook-state.js';

/**
 * What a workflow step falls back on when the AI CLI on its host lacks some of the hooks pdmux
 * relies on, and about how long that takes (docs/AUTOMATION.md section 2.2).
 *
 * The missing events are the agent's: it compares the settings file with the events it writes
 * for the CLI's version and names, for a partial install, the ones it lacks (`missing` in the
 * host's hook state). A state without names has the counts and no fallbacks; nothing here
 * guesses them.
 */

/** What an event is for, as a person reads it. Two events can be the same word. */
export type HookEventWord = 'start' | 'prompt' | 'tool' | 'toolFailed' | 'permission' | 'notice' | 'end' | 'endFailed' | 'interrupt' | 'sessionEnd';

const EVENT_WORD: Readonly<Record<string, HookEventWord>> = {
	SessionStart: 'start',
	UserPromptSubmit: 'prompt',
	PreToolUse: 'tool',
	PostToolUse: 'tool',
	PostToolUseFailure: 'toolFailed',
	PermissionRequest: 'permission',
	Notification: 'notice',
	Stop: 'end',
	StopFailure: 'endFailed',
	Interrupt: 'interrupt',
	SessionEnd: 'sessionEnd',
};

/** The words for events, once each, in the order given. */
export function hookEventWords(events: readonly string[]): HookEventWord[] {
	const words: HookEventWord[] = [];
	for (const event of events) {
		const word = EVENT_WORD[event];
		if (word && !words.includes(word)) words.push(word);
	}
	return words;
}

/** The step kinds whose outcome rests on the CLI's hooks: they wait for, or read, a turn. */
const HOOK_STEP_KINDS: ReadonlySet<string> = new Set(['agent.start', 'agent.prompt', 'agent.answer', 'agent.task', 'agent.wait', 'session.check']);

export function hookStepKind(kind: string): boolean {
	return HOOK_STEP_KINDS.has(kind);
}

/**
 * - `screen`: no hook speaks, so the profile's screen rules alone say what the CLI does.
 * - `boxBack`: no `Interrupt`; a plan declined with Escape ends once the input box is back.
 * - `idleNotice`: no `StopFailure`; a turn that fails on an API error ends at the CLI's idle
 *   notice and reads as a normal end.
 * - `quietScreen`: no `StopFailure` and no `Notification`; that turn ends on an unchanged screen.
 * - `noRecord`: a session check has no record of tool calls and can only answer `no-record`.
 * - `failedCallUnknown`: no `PostToolUseFailure`; a failed tool call's outcome reads as unknown.
 */
export type HookFallbackCode = 'screen' | 'boxBack' | 'idleNotice' | 'quietScreen' | 'noRecord' | 'failedCallUnknown';

export interface HookFallback {
	code: HookFallbackCode;
	/** About how long it takes, from docs/AUTOMATION.md section 2.2; null where it adds no wait. */
	seconds: number | null;
}

/** The input box back, measured on Claude Code 2.1.346 (docs/AUTOMATION.md section 2.2). */
export const BOX_BACK_SECONDS = 3;
/** The CLI's idle notice after an API error (`Notification`, `idle_prompt`), about. */
export const IDLE_NOTICE_SECONDS = 60;
/** An idle screen unchanged this long ends a turn the hook says runs (`source: quiet`). */
export const QUIET_SCREEN_SECONDS = 90;

/** What `stepKind` falls back on with `missing` events (every event when `absent`). */
export function hookFallbacks(stepKind: string, missing: readonly string[], absent: boolean): HookFallback[] {
	if (!hookStepKind(stepKind)) return [];
	const lacks = (event: string): boolean => absent || missing.includes(event);
	if (stepKind === 'session.check') {
		if (lacks('UserPromptSubmit') || lacks('PreToolUse') || lacks('PostToolUse')) return [{ code: 'noRecord', seconds: null }];
		return lacks('PostToolUseFailure') ? [{ code: 'failedCallUnknown', seconds: null }] : [];
	}
	if (absent) return [{ code: 'screen', seconds: null }];
	const fallbacks: HookFallback[] = [];
	if (lacks('Interrupt')) fallbacks.push({ code: 'boxBack', seconds: BOX_BACK_SECONDS });
	if (lacks('StopFailure')) fallbacks.push(lacks('Notification') ? { code: 'quietScreen', seconds: QUIET_SCREEN_SECONDS } : { code: 'idleNotice', seconds: IDLE_NOTICE_SECONDS });
	return fallbacks;
}

/** What a step records as it begins on a host whose hooks for its program are behind. */
export interface StepHookNote {
	program: string;
	state: 'partial' | 'absent';
	found: number | null;
	expected: number | null;
	/** For `partial`, the event names the agent reported missing; empty for `absent` or when it named none. */
	missing: string[];
	fallbacks: HookFallback[];
}

/**
 * The note for a step of `stepKind` working with `program` on a host whose reported hook state
 * is `hookState`; null when there is nothing to say: hooks installed, the state unknown (an
 * older agent), a program pdmux has no hooks for, or a step that does not rest on hooks.
 */
export function stepHookNote(stepKind: string, program: string | null, hookState: unknown): StepHookNote | null {
	if (!program || !hookStepKind(stepKind)) return null;
	// The agent reports only the programs it has hooks for: another program finds no reading.
	const reading = hookReadings(hookState, null)?.find((candidate) => candidate.id === program);
	if (!reading || (reading.kind !== 'partial' && reading.kind !== 'absent')) return null;
	const absent = reading.kind === 'absent';
	const missing = absent ? [] : (reading.missing ?? []);
	return { program, state: reading.kind, found: reading.found, expected: reading.expected, missing, fallbacks: hookFallbacks(stepKind, missing, absent) };
}
