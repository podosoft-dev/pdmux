/**
 * The words for what a session is doing, shared by every surface that says it: the pane
 * title, the target picker and the consumer's own lists. One table, so "working" cannot read
 * one way in a pane and another in a list.
 *
 * The judgement (`describeActivity`) is `@pdmux/core`'s; this is only how it is worded.
 */
import { sessionPhase, type ActivityView, type SessionPhase } from '@pdmux/core';
import { type Translate, translator } from './i18n.js';

/**
 * ONE WORD PER STATE (2026-12 review): the pane head said "Claude ready 5m" where the lists said
 * "done". The word is the session's phase; the program moved into the meta beside it.
 */
const PHASE_WORDS: Record<SessionPhase, [string, string]> = {
	needs: ['pdmux.pane.phase.needs', 'Needs you'],
	working: ['pdmux.pane.phase.working', 'Working'],
	done: ['pdmux.pane.phase.done', 'Done'],
	idle: ['pdmux.pane.phase.idle', 'Idle'],
};

/** The word for a phase: "Needs you", "Working", "Done", "Idle". */
export function phaseWord(phase: SessionPhase, t?: Translate): string {
	const [key, fallback] = PHASE_WORDS[phase];
	return translator(t)(key, fallback);
}

/** The state as its one word (`phaseWord` of the session's phase). */
export function activityWord(view: ActivityView, t?: Translate): string {
	return phaseWord(sessionPhase(view), t);
}

/** Minutes or hours in the state, or `''` when it is unknown or under a minute. */
export function activityElapsed(view: ActivityView, t?: Translate): string {
	const age = view.age;
	if (!age.known || age.unit === 'now') return '';
	const tr = translator(t);
	return age.unit === 'minute'
		? tr('pdmux.pane.activity.minutes', '{n}m').replace('{n}', String(age.value))
		: tr('pdmux.pane.activity.hours', '{n}h').replace('{n}', String(age.value));
}

/** Program · model · effort · elapsed, whichever are known. An empty shell is not timed. */
export function activityMeta(view: ActivityView, t?: Translate): string {
	return [view.tone === 'free' ? '' : view.program, view.model, view.effort, view.tone === 'free' ? '' : activityElapsed(view, t)]
		.filter((part): part is string => !!part)
		.join(' · ');
}

/** The whole of it, for an accessible name or a list cell. */
export function activityLabel(view: ActivityView, t?: Translate): string {
	return [activityWord(view, t), activityMeta(view, t)].filter(Boolean).join(' · ');
}
