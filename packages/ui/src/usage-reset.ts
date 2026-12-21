/**
 * The words for an account whose limits have all reset, shared by every surface that says it: the usage row and the
 * consumer's own lists. Whether they have is `@pdmux/core`'s to say (`agentRow`); this is only how it is worded.
 */
import type { UsageReset } from '@pdmux/core';
import { type Translate, translator } from './i18n.js';

/** "all limits reset 2d ago": minutes under an hour, hours under two days, then days. */
export function usageResetText({ age }: UsageReset, t?: Translate): string {
	const tr = translator(t);
	if (age.unit === 'now') return tr('pdmux.usage.resetNow', 'all limits reset just now');
	const days = age.unit === 'hour' && age.value >= 48;
	const unit = days
		? tr('pdmux.usage.days', '{n}d')
		: age.unit === 'hour'
			? tr('pdmux.pane.activity.hours', '{n}h')
			: tr('pdmux.pane.activity.minutes', '{n}m');
	return tr('pdmux.usage.resetAgo', 'all limits reset {age} ago').replace('{age}', unit.replace('{n}', String(days ? Math.floor(age.value / 24) : age.value)));
}
