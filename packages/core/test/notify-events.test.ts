import { describe, expect, it } from 'vitest';
import { PDMUX_NOTIFY_EVENTS, notifySeverityOf } from '../src/notify-events.js';

// PodoKit's notifier accepts an event of letters, digits and `._:-`; a rule glob is
// matched against exactly these names, so an invalid one could never be routed.
const EVENT_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,127}$/;

describe('[TC-PDNOTIFY-005] pdmux notification events', () => {
	it('names every event so a notifier rule can match it, once', () => {
		const names = PDMUX_NOTIFY_EVENTS.map((entry) => entry.event);
		for (const name of names) expect(name).toMatch(EVENT_PATTERN);
		expect(new Set(names).size).toBe(names.length);
		expect(new Set(PDMUX_NOTIFY_EVENTS.map((entry) => entry.key)).size).toBe(names.length);
	});

	it('keeps the names rules depend on', () => {
		expect(PDMUX_NOTIFY_EVENTS.map((entry) => entry.event)).toEqual(expect.arrayContaining([
			'session.waiting', 'session.restarted', 'usage.threshold', 'host.offline',
			'workflow.run.failed', 'workflow.approval.requested', 'workflow.notify',
		]));
		expect(notifySeverityOf('host.offline')).toBe('critical');
		expect(notifySeverityOf('workflow.notify')).toBe('info');
	});
});
