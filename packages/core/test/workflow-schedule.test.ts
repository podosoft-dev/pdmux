import { describe, expect, it } from 'vitest';
import {
	cronOfShape,
	nextScheduleRuns,
	parseCron,
	shapeOfFields,
	storeSchedule,
	viewSchedule,
	zoneObservesDst,
	zoneOffsetMinutes,
	type ScheduleShape,
} from '../src/index.js';

// A Thursday, in winter (no zone below is in daylight saving time on this date).
const NOW = Date.UTC(2026, 11, 10, 3, 0);

describe('[TC-PDFLOW-025] the schedule builder reads and writes crons', () => {
	const shapes: ScheduleShape[] = [
		{ kind: 'minutes', every: 15, start: 0 },
		{ kind: 'minutes', every: 1, start: 0 },
		{ kind: 'hours', every: 2, start: 0, minute: 30 },
		{ kind: 'hours', every: 1, start: 0, minute: 5 },
		{ kind: 'daily', hour: 9, minute: 0 },
		{ kind: 'weekdays', hour: 9, minute: 0 },
		{ kind: 'weekly', days: [1, 3], hour: 18, minute: 30 },
		{ kind: 'monthly', day: 15, hour: 8, minute: 0 },
	];

	it.each(shapes)('reads $kind back from the cron it writes', (shape) => {
		const fields = parseCron(cronOfShape(shape));
		expect(fields).not.toBeNull();
		expect(shapeOfFields(fields!)).toEqual(shape);
	});

	it('writes crons a person would', () => {
		expect(cronOfShape({ kind: 'minutes', every: 15, start: 0 })).toBe('*/15 * * * *');
		expect(cronOfShape({ kind: 'hours', every: 2, start: 0, minute: 30 })).toBe('30 */2 * * *');
		expect(cronOfShape({ kind: 'weekdays', hour: 9, minute: 0 })).toBe('0 9 * * 1-5');
		expect(cronOfShape({ kind: 'weekly', days: [1, 3], hour: 18, minute: 30 })).toBe('30 18 * * 1,3');
		expect(cronOfShape({ kind: 'monthly', day: 1, hour: 8, minute: 0 })).toBe('0 8 1 * *');
	});

	it('reads names, a zero seconds field, Sunday as 7 and question marks', () => {
		expect(shapeOfFields(parseCron('0 0 9 ? * MON-FRI')!)).toEqual({ kind: 'weekdays', hour: 9, minute: 0 });
		expect(shapeOfFields(parseCron('0 9 * * 7')!)).toEqual({ kind: 'weekly', days: [0], hour: 9, minute: 0 });
	});

	it('leaves what it cannot read to the cron field', () => {
		expect(parseCron('0 9 L * *')).toBeNull();
		expect(parseCron('0 9 * * 1#2')).toBeNull();
		expect(parseCron('30 0 9 * * *')).toBeNull();
		expect(parseCron('0 9 * *')).toBeNull();
		expect(parseCron('61 9 * * *')).toBeNull();
		// Readable, but no builder shape: two times a day, or a month.
		expect(shapeOfFields(parseCron('0 9,18 * * *')!)).toBeNull();
		expect(shapeOfFields(parseCron('0 9 1 1 *')!)).toBeNull();
	});
});

describe('[TC-PDFLOW-026] a schedule made in the browser zone is stored in UTC', () => {
	it('moves the weekday back when the time crosses midnight', () => {
		expect(storeSchedule({ kind: 'weekly', days: [1], hour: 9, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 0 * * 1', timezone: 'UTC', exact: true });
		expect(storeSchedule({ kind: 'weekly', days: [1], hour: 8, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 23 * * 0', timezone: 'UTC', exact: true });
		expect(storeSchedule({ kind: 'weekdays', hour: 8, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 23 * * 0-4', timezone: 'UTC', exact: true });
		expect(storeSchedule({ kind: 'daily', hour: 9, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 0 * * *', timezone: 'UTC', exact: true });
	});

	it('moves steps and fractional offsets exactly', () => {
		expect(storeSchedule({ kind: 'hours', every: 2, start: 0, minute: 30 }, 'Asia/Seoul', NOW).cron).toBe('30 1-23/2 * * *');
		expect(storeSchedule({ kind: 'minutes', every: 15, start: 0 }, 'Asia/Kolkata', NOW).cron).toBe('*/15 * * * *');
		expect(storeSchedule({ kind: 'minutes', every: 20, start: 0 }, 'Asia/Kolkata', NOW).cron).toBe('10-59/20 * * * *');
		expect(storeSchedule({ kind: 'daily', hour: 9, minute: 0 }, 'Asia/Kolkata', NOW).cron).toBe('30 3 * * *');
	});

	it('moves a day of the month only when both days exist in every month', () => {
		expect(storeSchedule({ kind: 'monthly', day: 15, hour: 8, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 23 14 * *', timezone: 'UTC', exact: true });
		expect(storeSchedule({ kind: 'monthly', day: 1, hour: 10, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 1 1 * *', timezone: 'UTC', exact: true });
		// The 1st at 08:00 in Seoul is the previous month's last day in UTC: it stays in Seoul.
		expect(storeSchedule({ kind: 'monthly', day: 1, hour: 8, minute: 0 }, 'Asia/Seoul', NOW)).toEqual({ cron: '0 8 1 * *', timezone: 'Asia/Seoul', exact: false });
		expect(storeSchedule({ kind: 'monthly', day: 29, hour: 8, minute: 0 }, 'Asia/Seoul', NOW).exact).toBe(false);
	});

	it('stores a cron typed in the browser zone the same way', () => {
		expect(storeSchedule('0 9 * * 1-5', 'Asia/Seoul', NOW)).toEqual({ cron: '0 0 * * 1-5', timezone: 'UTC', exact: true });
		expect(storeSchedule('0 9 1 1 *', 'Asia/Seoul', NOW)).toEqual({ cron: '0 9 1 1 *', timezone: 'Asia/Seoul', exact: false });
		expect(storeSchedule('0 9 * * *', 'UTC', NOW)).toEqual({ cron: '0 9 * * *', timezone: 'UTC', exact: true });
	});

	it('shows a stored UTC schedule in the browser zone', () => {
		const view = viewSchedule('0 23 * * 0', 'UTC', 'Asia/Seoul', NOW);
		expect(view).toMatchObject({ zone: 'Asia/Seoul', inViewZone: true, shape: { kind: 'weekly', days: [1], hour: 8, minute: 0 } });
		expect(viewSchedule('0 0 * * 1-5', 'UTC', 'Asia/Seoul', NOW).shape).toEqual({ kind: 'weekdays', hour: 9, minute: 0 });
	});

	it('shows a schedule saved in another zone in the browser zone', () => {
		// An existing definition, saved before the editor stored UTC.
		const view = viewSchedule('0 9 * * 1-5', 'America/New_York', 'Asia/Seoul', NOW);
		expect(view).toMatchObject({ zone: 'Asia/Seoul', inViewZone: true, shape: { kind: 'weekdays', hour: 23, minute: 0 } });
		expect(viewSchedule('0 20 * * 1-5', 'America/New_York', 'Asia/Seoul', NOW).shape).toEqual({ kind: 'weekly', days: [2, 3, 4, 5, 6], hour: 10, minute: 0 });
	});

	it('keeps a schedule that cannot move in its own zone', () => {
		const view = viewSchedule('0 8 1 * *', 'Asia/Seoul', 'UTC', NOW);
		expect(view).toMatchObject({ zone: 'Asia/Seoul', inViewZone: false, cron: '0 8 1 * *', shape: { kind: 'monthly', day: 1 } });
		expect(viewSchedule('0 9 L * *', 'UTC', 'Asia/Seoul', NOW)).toMatchObject({ fields: null, zone: 'UTC', inViewZone: false });
	});

	it('round-trips every shape through UTC', () => {
		const shapes: ScheduleShape[] = [
			{ kind: 'weekly', days: [0, 6], hour: 7, minute: 45 },
			{ kind: 'weekdays', hour: 23, minute: 59 },
			{ kind: 'hours', every: 3, start: 0, minute: 10 },
			{ kind: 'monthly', day: 28, hour: 12, minute: 0 },
		];
		for (const zone of ['Asia/Seoul', 'America/Los_Angeles', 'Asia/Kathmandu']) {
			for (const shape of shapes) {
				const stored = storeSchedule(shape, zone, NOW);
				expect(viewSchedule(stored.cron, stored.timezone, zone, NOW).shape, `${zone} ${JSON.stringify(shape)}`).toEqual(shape);
			}
		}
	});

	it('tells a zone with daylight saving from one without', () => {
		expect(zoneObservesDst('Asia/Seoul', NOW)).toBe(false);
		expect(zoneObservesDst('America/New_York', NOW)).toBe(true);
		expect(zoneOffsetMinutes('Asia/Seoul', NOW)).toBe(540);
		expect(zoneOffsetMinutes('Asia/Kathmandu', NOW)).toBe(345);
	});

	it('lists the next runs as the server reads the cron', () => {
		expect(nextScheduleRuns('0 0 * * 1', 'UTC', NOW, 3)?.map((at) => at.toISOString())).toEqual([
			'2026-12-14T00:00:00.000Z',
			'2026-12-21T00:00:00.000Z',
			'2026-12-28T00:00:00.000Z',
		]);
		expect(nextScheduleRuns('0 9 * * *', 'Asia/Seoul', NOW, 2)?.map((at) => at.toISOString())).toEqual([
			'2026-12-11T00:00:00.000Z',
			'2026-12-12T00:00:00.000Z',
		]);
		expect(nextScheduleRuns('*/15 * * * *', 'UTC', NOW, 2)?.map((at) => at.toISOString())).toEqual([
			'2026-12-10T03:15:00.000Z',
			'2026-12-10T03:30:00.000Z',
		]);
		// Across daylight saving time the wall-clock time holds and the instant moves.
		expect(nextScheduleRuns('0 9 1 * *', 'America/New_York', Date.UTC(2026, 5, 15), 1)?.[0]?.toISOString()).toBe('2026-07-01T13:00:00.000Z');
		expect(nextScheduleRuns('0 9 1 * *', 'America/New_York', Date.UTC(2026, 11, 15), 1)?.[0]?.toISOString()).toBe('2027-01-01T14:00:00.000Z');
		expect(nextScheduleRuns('0 9 30 2 *', 'UTC', NOW, 1)).toEqual([]);
		expect(nextScheduleRuns('0 9 L * *', 'UTC', NOW, 1)).toBeNull();
	});
});
