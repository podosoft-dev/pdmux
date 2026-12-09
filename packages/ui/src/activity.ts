/**
 * The words for what a session is doing, shared by every surface that says it: the pane
 * title, the target picker and the consumer's own lists. One table, so "working" cannot read
 * one way in a pane and another in a list.
 *
 * The judgement (`describeActivity`) is `@pdmux/core`'s; this is only how it is worded.
 */
import type { ActivityTone, ActivityView } from '@pdmux/core';
import { type Translate, translator } from './i18n.js';

const WORDS: Record<ActivityTone, [string, string]> = {
	working: ['pdmux.pane.activity.working', '{program} working'],
	attention: ['pdmux.pane.activity.attention', '{program} needs you'],
	ready: ['pdmux.pane.activity.ready', '{program} ready'],
	typing: ['pdmux.pane.activity.typing', '{program} · typing'],
	ai: ['pdmux.pane.activity.ai', '{program}'],
	program: ['pdmux.pane.activity.program', '{program} running'],
	free: ['pdmux.pane.activity.free', 'Empty shell'],
};

/** The state as a short phrase: "Claude working", "vim running", "Empty shell". */
export function activityWord(view: ActivityView, t?: Translate): string {
	const [key, fallback] = WORDS[view.tone];
	return translator(t)(key, fallback).replace('{program}', view.program ?? '');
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

/** Model · effort · elapsed, whichever are known. An empty shell is not timed. */
export function activityMeta(view: ActivityView, t?: Translate): string {
	return [view.model, view.effort, view.tone === 'free' ? '' : activityElapsed(view, t)]
		.filter((part): part is string => !!part)
		.join(' · ');
}

/** The whole of it, for an accessible name or a list cell. */
export function activityLabel(view: ActivityView, t?: Translate): string {
	return [activityWord(view, t), activityMeta(view, t)].filter(Boolean).join(' · ');
}
