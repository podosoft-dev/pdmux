/**
 * The words for how old an AI usage value is, shared by every surface that says it: the usage row and the consumer's own
 * lists. Which limits have reset and how old a value is are `@pdmux/core`'s to say (`agentRow`); this is only how it is worded.
 */
import { type AgentRow, type RelativeAge, USAGE_AGE_SAID_MS, type UsageReset } from '@pdmux/core';
import { type Translate, translator } from './i18n.js';

/** "5m", "3h", "2d": minutes under an hour, hours under two days, then days. Empty under a minute. */
function spanText(age: RelativeAge, t?: Translate): string {
	const tr = translator(t);
	if (age.unit === 'now') return '';
	const days = age.unit === 'hour' && age.value >= 48;
	const unit = days
		? tr('pdmux.usage.days', '{n}d')
		: age.unit === 'hour'
			? tr('pdmux.pane.activity.hours', '{n}h')
			: tr('pdmux.pane.activity.minutes', '{n}m');
	return unit.replace('{n}', String(days ? Math.floor(age.value / 24) : age.value));
}

/** "all limits reset 2d ago". */
export function usageResetText({ age }: UsageReset, t?: Translate): string {
	const tr = translator(t);
	const span = spanText(age, t);
	return span ? tr('pdmux.usage.resetAgo', 'all limits reset {age} ago').replace('{age}', span) : tr('pdmux.usage.resetNow', 'all limits reset just now');
}

/** "measured 3h ago"; empty when nobody knows when it was. */
export function usageMeasuredText(age: RelativeAge, t?: Translate): string {
	const tr = translator(t);
	if (!age.known) return '';
	const span = spanText(age, t);
	return span ? tr('pdmux.usage.measuredAgo', 'measured {age} ago').replace('{age}', span) : tr('pdmux.usage.measuredNow', 'measured just now');
}

/** The same, for text that stands on a screen: empty also while the value is as good as current (`USAGE_AGE_SAID_MS`). */
export function usageAgeText(age: RelativeAge, t?: Translate): string {
	return age.ageMs >= USAGE_AGE_SAID_MS ? usageMeasuredText(age, t) : '';
}

/** "measured on another host with this account", for a value that did not come from this one. */
export function usageElsewhereText(t?: Translate): string {
	return translator(t)('pdmux.usage.elsewhere', 'measured on another host with this account');
}

/**
 * What a row says of its age: one text for all of its windows, and "7d: measured 3h ago" for each of those that are old
 * where they were not measured together.
 */
export function usageRowAgeText(windows: AgentRow['windows'], label: (window: AgentRow['windows'][number]) => string, t?: Translate): string {
	const texts = windows.map((window) => usageAgeText(window.age, t));
	if (texts.every((text) => text === texts[0])) return texts[0] ?? '';
	return windows.flatMap((window, index) => (texts[index] ? [`${label(window)}: ${texts[index]}`] : [])).join(' · ');
}
