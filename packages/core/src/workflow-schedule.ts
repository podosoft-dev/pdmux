/**
 * A schedule trigger as a person reads and edits it.
 *
 * The stored form is a cron and the zone it is read in (`trigger.schedule`). A person
 * never needs to see either: the editor works in the browser's zone, in shapes such as
 * "weekdays at 09:00", and the definition stores the same instants as a cron in UTC.
 *
 * ⚠ A UTC CRON IS A FIXED OFFSET. Converting "09:00 in Seoul" to "00:00 UTC" is exact
 * for a zone without daylight saving; in a zone with it, the UTC cron fires an hour
 * off local time for half the year. `zoneObservesDst` lets the editor say so.
 *
 * ⚠ NOT EVERY SCHEDULE CONVERTS. A day of the month that crosses midnight would move to
 * a day some months do not have ("the 1st at 08:00 in Seoul" is "the last day of the
 * previous month at 23:00 UTC", which cron cannot write). Such a schedule stays in the
 * zone it was made in, and `toStoredSchedule` reports `exact: false` so the editor can
 * say which zone it runs in rather than pretend.
 *
 * The cron reader matches what the server's queues accept for the shapes it knows
 * (numbers, `*`, steps, ranges, lists, month and weekday names, a `0` seconds field);
 * anything else (`L`, `W`, `#`) is left to the server and shown as the cron itself.
 */

/** Steps that divide an hour, so "every N minutes" is even across the hour boundary. */
export const SCHEDULE_MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30] as const;
/** Steps that divide a day, for the same reason. */
export const SCHEDULE_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;
/** The days `weekdays` means: Monday to Friday, as cron numbers them (Sunday is 0). */
export const SCHEDULE_WEEKDAYS = [1, 2, 3, 4, 5] as const;

/** A schedule the editor draws. Every time is wall-clock time in the zone it is read in. */
export type ScheduleShape =
	| { kind: 'minutes'; every: number; start: number }
	| { kind: 'hours'; every: number; start: number; minute: number }
	| { kind: 'daily'; hour: number; minute: number }
	| { kind: 'weekdays'; hour: number; minute: number }
	| { kind: 'weekly'; days: number[]; hour: number; minute: number }
	| { kind: 'monthly'; day: number; hour: number; minute: number };

export type ScheduleKind = ScheduleShape['kind'];

/** A cron's fields as the sets of values they match. */
export interface CronFields {
	minutes: number[];
	hours: number[];
	/** Days of the month, 1–31. */
	days: number[];
	/** 1–12. */
	months: number[];
	/** 0 (Sunday) – 6. */
	weekdays: number[];
	/** The day-of-month field was `*`: cron joins the two day fields with OR only when both are set. */
	dayAny: boolean;
	weekdayAny: boolean;
}

/** A stored schedule as the editor shows it. */
export interface ScheduleView {
	/** Null when the cron uses syntax this reader does not know; `cron` is then the stored one. */
	fields: CronFields | null;
	/** The builder's shape, or null when the schedule only fits the cron field. */
	shape: ScheduleShape | null;
	/** The cron in `zone`. */
	cron: string;
	/** The zone `cron` and every time in `shape` are read in. */
	zone: string;
	/** False when the schedule could not be moved into the zone asked for and is shown in its own. */
	inViewZone: boolean;
}

/** What the definition stores. */
export interface StoredSchedule {
	cron: string;
	timezone: string;
	/** False when the schedule stays in the zone it was made in, because UTC cannot express it. */
	exact: boolean;
}

const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const CRON_MAX = 120;
const DAY = 1_440;
const WEEK = 7 * DAY;

function range(from: number, to: number, step = 1): number[] {
	const out: number[] = [];
	for (let value = from; value <= to; value += step) out.push(value);
	return out;
}

function sorted(values: Iterable<number>): number[] {
	return [...new Set(values)].sort((a, b) => a - b);
}

function numberOf(text: string, min: number, max: number, names?: readonly string[]): number | null {
	const named = names?.indexOf(text.toUpperCase()) ?? -1;
	const value = named >= 0 ? named + (min === 1 ? 1 : 0) : /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
	return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** One field: `*`, `*\/s`, `n`, `a-b`, `a-b/s`, `n/s`, and lists of those. */
function parseField(text: string, min: number, max: number, names?: readonly string[]): number[] | null {
	const out: number[] = [];
	for (const item of text.split(',')) {
		const [base = '', stepText, extra] = item.split('/');
		if (extra !== undefined || base === '') return null;
		const step = stepText === undefined ? 1 : /^\d{1,2}$/.test(stepText) ? Number(stepText) : 0;
		if (step < 1) return null;
		let from: number | null;
		let to: number | null;
		if (base === '*' || base === '?') {
			from = min;
			to = max;
		} else if (base.includes('-')) {
			const [a = '', b = '', more] = base.split('-');
			if (more !== undefined) return null;
			from = numberOf(a, min, max, names);
			to = numberOf(b, min, max, names);
		} else {
			from = numberOf(base, min, max, names);
			to = stepText === undefined ? from : max;
		}
		if (from === null || to === null || from > to) return null;
		out.push(...range(from, to, step));
	}
	return sorted(out);
}

/** The cron's fields, or null when it uses syntax this reader does not know. */
export function parseCron(cron: string): CronFields | null {
	const parts = cron.trim().split(/\s+/);
	if (parts.length === 6) {
		// A seconds field: the server's queues take it, and only `0` fires once a minute.
		if (parts.shift() !== '0') return null;
	}
	if (parts.length !== 5) return null;
	const [minuteText = '', hourText = '', dayText = '', monthText = '', weekdayText = ''] = parts;
	const minutes = parseField(minuteText, 0, 59);
	const hours = parseField(hourText, 0, 23);
	const days = parseField(dayText, 1, 31);
	const months = parseField(monthText, 1, 12, MONTH_NAMES);
	// 7 is Sunday too.
	const weekdays = parseField(weekdayText, 0, 7, WEEKDAY_NAMES);
	if (!minutes || !hours || !days || !months || !weekdays) return null;
	return {
		minutes,
		hours,
		days,
		months,
		weekdays: sorted(weekdays.map((day) => day % 7)),
		dayAny: dayText === '*' || dayText === '?',
		weekdayAny: weekdayText === '*' || weekdayText === '?',
	};
}

/** The first value and step when `values` is start, start+step, … up to `max`; else null. */
function progression(values: readonly number[], max: number): { start: number; step: number } | null {
	const [start, second] = values;
	if (start === undefined) return null;
	const step = second === undefined ? max + 1 : second - start;
	if (step <= 0 || start >= step) return null;
	const expected = range(start, max, step);
	return expected.length === values.length && expected.every((value, index) => values[index] === value) ? { start, step } : null;
}

function isAll(values: readonly number[], min: number, max: number): boolean {
	return values.length === max - min + 1;
}

/** The builder's shape for these fields, or null when only a cron says it. */
export function shapeOfFields(fields: CronFields): ScheduleShape | null {
	if (!isAll(fields.months, 1, 12)) return null;
	const [minute] = fields.minutes;
	const [hour] = fields.hours;
	const oneTime = fields.minutes.length === 1 && fields.hours.length === 1 && minute !== undefined && hour !== undefined;
	if (fields.dayAny && fields.weekdayAny) {
		if (isAll(fields.hours, 0, 23)) {
			const every = progression(fields.minutes, 59);
			if (every && (SCHEDULE_MINUTE_STEPS as readonly number[]).includes(every.step)) return { kind: 'minutes', every: every.step, start: every.start };
		}
		if (fields.minutes.length === 1 && minute !== undefined && fields.hours.length > 1) {
			const every = progression(fields.hours, 23);
			if (every && (SCHEDULE_HOUR_STEPS as readonly number[]).includes(every.step)) return { kind: 'hours', every: every.step, start: every.start, minute };
		}
		return oneTime ? { kind: 'daily', hour, minute } : null;
	}
	if (fields.dayAny && !fields.weekdayAny && oneTime) {
		const weekdays = fields.weekdays.length === SCHEDULE_WEEKDAYS.length && SCHEDULE_WEEKDAYS.every((day) => fields.weekdays.includes(day));
		return weekdays ? { kind: 'weekdays', hour, minute } : { kind: 'weekly', days: [...fields.weekdays], hour, minute };
	}
	const [day] = fields.days;
	if (!fields.dayAny && fields.weekdayAny && oneTime && fields.days.length === 1 && day !== undefined) {
		return { kind: 'monthly', day, hour, minute };
	}
	return null;
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(Number.isFinite(value) ? value : min)));
}

/** A shape's fields; out-of-range numbers are brought into range. */
export function fieldsOfShape(shape: ScheduleShape): CronFields {
	const base = { days: range(1, 31), months: range(1, 12), weekdays: range(0, 6), dayAny: true, weekdayAny: true };
	switch (shape.kind) {
		case 'minutes': {
			const every = clampInt(shape.every, 1, 30);
			return { ...base, minutes: range(clampInt(shape.start, 0, every - 1), 59, every), hours: range(0, 23) };
		}
		case 'hours': {
			const every = clampInt(shape.every, 1, 12);
			return { ...base, minutes: [clampInt(shape.minute, 0, 59)], hours: range(clampInt(shape.start, 0, every - 1), 23, every) };
		}
		case 'daily':
			return { ...base, minutes: [clampInt(shape.minute, 0, 59)], hours: [clampInt(shape.hour, 0, 23)] };
		case 'weekdays':
			return { ...base, minutes: [clampInt(shape.minute, 0, 59)], hours: [clampInt(shape.hour, 0, 23)], weekdays: [...SCHEDULE_WEEKDAYS], weekdayAny: false };
		case 'weekly': {
			const days = sorted(shape.days.map((day) => clampInt(day, 0, 7) % 7));
			return { ...base, minutes: [clampInt(shape.minute, 0, 59)], hours: [clampInt(shape.hour, 0, 23)], ...(days.length > 0 ? { weekdays: days, weekdayAny: false } : {}) };
		}
		case 'monthly':
			return { ...base, minutes: [clampInt(shape.minute, 0, 59)], hours: [clampInt(shape.hour, 0, 23)], days: [clampInt(shape.day, 1, 31)], dayAny: false };
	}
}

/** A field written as briefly as cron allows. */
function fieldText(values: readonly number[], min: number, max: number): string {
	if (isAll(values, min, max)) return '*';
	if (values.length === 1) return String(values[0]);
	// A step reads better than a list from three values on, or from the field's start.
	const every = progression(values.map((value) => value - min), max - min);
	if (every && (every.start === 0 || values.length >= 3)) return every.start === 0 ? `*/${every.step}` : `${every.start + min}-${max}/${every.step}`;
	const runs: string[] = [];
	let index = 0;
	while (index < values.length) {
		let end = index;
		while (end + 1 < values.length && values[end + 1] === (values[end] ?? 0) + 1) end++;
		const first = values[index];
		const last = values[end];
		runs.push(end - index >= 2 ? `${first}-${last}` : end > index ? `${first},${last}` : String(first));
		index = end + 1;
	}
	return runs.join(',');
}

/** The cron for these fields. */
export function cronOfFields(fields: CronFields): string {
	return [
		fieldText(fields.minutes, 0, 59),
		fieldText(fields.hours, 0, 23),
		fields.dayAny ? '*' : fieldText(fields.days, 1, 31),
		fieldText(fields.months, 1, 12),
		fields.weekdayAny ? '*' : fieldText(fields.weekdays, 0, 6),
	].join(' ');
}

export function cronOfShape(shape: ScheduleShape): string {
	return cronOfFields(fieldsOfShape(shape));
}

/** `set` as minute × hour (× weekday) when it is exactly that product; else null. */
function product(set: ReadonlySet<number>, period: number): { minutes: number[]; hours: number[]; weekdays: number[] } | null {
	const minutes = sorted([...set].map((at) => at % 60));
	const hours = sorted([...set].map((at) => Math.floor((at % DAY) / 60)));
	const weekdays = sorted([...set].map((at) => Math.floor(at / DAY)));
	if (minutes.length * hours.length * weekdays.length !== set.size) return null;
	for (const weekday of weekdays) for (const hour of hours) for (const minute of minutes) {
		if (!set.has((weekday * DAY + hour * 60 + minute) % period)) return null;
	}
	return { minutes, hours, weekdays };
}

const mod = (value: number, by: number): number => ((value % by) + by) % by;

/**
 * The same instants with every wall-clock time moved `delta` minutes, or null when
 * cron cannot write the result exactly (a day of the month that would cross into a
 * day some months lack, a month that would change, both day fields set).
 */
export function shiftFields(fields: CronFields, delta: number): CronFields | null {
	if (delta === 0) return fields;
	if (!isAll(fields.months, 1, 12) || (!fields.dayAny && !fields.weekdayAny)) return null;
	const times = fields.hours.flatMap((hour) => fields.minutes.map((minute) => hour * 60 + minute));
	if (fields.dayAny && fields.weekdayAny) {
		const shifted = product(new Set(times.map((at) => mod(at + delta, DAY))), DAY);
		return shifted ? { ...fields, minutes: shifted.minutes, hours: shifted.hours } : null;
	}
	if (fields.dayAny) {
		const week = new Set(fields.weekdays.flatMap((weekday) => times.map((at) => mod(weekday * DAY + at + delta, WEEK))));
		const shifted = product(week, WEEK);
		return shifted ? { ...fields, ...shifted } : null;
	}
	// A day of the month: every time must land on the same side of midnight, and both
	// the old and the new day must exist in every month (1–28).
	const carries = new Set(times.map((at) => Math.floor((at + delta) / DAY)));
	if (carries.size !== 1) return null;
	const [carry = 0] = carries;
	const days = fields.days.map((day) => day + carry);
	if (carry !== 0 && [...fields.days, ...days].some((day) => day < 1 || day > 28)) return null;
	const shifted = product(new Set(times.map((at) => mod(at + delta, DAY))), DAY);
	return shifted ? { ...fields, minutes: shifted.minutes, hours: shifted.hours, days: sorted(days) } : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(zone: string): Intl.DateTimeFormat {
	let formatter = formatters.get(zone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
			hourCycle: 'h23',
			year: 'numeric',
			month: 'numeric',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
			second: 'numeric',
		});
		formatters.set(zone, formatter);
	}
	return formatter;
}

/** True when the runtime knows `zone` as an IANA time zone. */
export function isTimeZone(zone: string): boolean {
	try {
		partsFormatter(zone);
		return true;
	} catch {
		return false;
	}
}

interface WallTime {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
}

function wallTime(zone: string, at: number): WallTime & { second: number } {
	const parts: Record<string, number> = {};
	for (const part of partsFormatter(zone).formatToParts(new Date(at))) {
		if (part.type !== 'literal') parts[part.type] = Number(part.value);
	}
	return { year: parts.year ?? 1970, month: parts.month ?? 1, day: parts.day ?? 1, hour: (parts.hour ?? 0) % 24, minute: parts.minute ?? 0, second: parts.second ?? 0 };
}

/** Minutes `zone` is ahead of UTC at `at` (Seoul: 540). */
export function zoneOffsetMinutes(zone: string, at: Date | number): number {
	const time = typeof at === 'number' ? at : at.getTime();
	const whole = Math.floor(time / 1000) * 1000;
	const wall = wallTime(zone, whole);
	return Math.round((Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - whole) / 60_000);
}

/** True when `zone`'s offset differs between January and July of `at`'s year. */
export function zoneObservesDst(zone: string, at: Date | number = Date.now()): boolean {
	const year = new Date(at).getUTCFullYear();
	return zoneOffsetMinutes(zone, Date.UTC(year, 0, 1)) !== zoneOffsetMinutes(zone, Date.UTC(year, 6, 1));
}

/** The instant a wall-clock time in `zone` names. */
function instantOf(zone: string, wall: WallTime): number {
	const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
	const first = guess - zoneOffsetMinutes(zone, guess) * 60_000;
	const second = guess - zoneOffsetMinutes(zone, first) * 60_000;
	return second;
}

/**
 * A stored schedule moved into `viewZone` for the editor, at the offsets in force at
 * `now`. When it cannot be moved exactly it stays in its own zone and says so.
 */
export function viewSchedule(cron: string, timezone: string | undefined, viewZone: string, now: Date | number = Date.now()): ScheduleView {
	const stored = timezone && isTimeZone(timezone) ? timezone : 'UTC';
	const zone = isTimeZone(viewZone) ? viewZone : stored;
	const fields = parseCron(cron);
	if (!fields) return { fields: null, shape: null, cron, zone: stored, inViewZone: stored === zone };
	const delta = zoneOffsetMinutes(zone, now) - zoneOffsetMinutes(stored, now);
	const moved = stored === zone ? fields : shiftFields(fields, delta);
	if (!moved) return { fields, shape: shapeOfFields(fields), cron, zone: stored, inViewZone: false };
	return { fields: moved, shape: shapeOfFields(moved), cron: moved === fields ? cron.trim() : cronOfFields(moved), zone, inViewZone: true };
}

/**
 * What to store for a schedule a person made in `viewZone`: the cron in UTC when it
 * converts exactly at the offsets in force at `now`, else the cron in `viewZone`.
 * A cron this reader does not know is stored as it was written, in `viewZone`.
 */
export function storeSchedule(schedule: ScheduleShape | string, viewZone: string, now: Date | number = Date.now()): StoredSchedule {
	const fields = typeof schedule === 'string' ? parseCron(schedule) : fieldsOfShape(schedule);
	const local = typeof schedule === 'string' ? schedule.trim() : cronOfShape(schedule);
	const zone = isTimeZone(viewZone) ? viewZone : 'UTC';
	if (!fields) return { cron: local, timezone: zone, exact: zone === 'UTC' };
	if (zone === 'UTC') return { cron: local, timezone: 'UTC', exact: true };
	const moved = shiftFields(fields, -zoneOffsetMinutes(zone, now));
	const cron = moved ? cronOfFields(moved) : null;
	if (cron && cron.length <= CRON_MAX) return { cron, timezone: 'UTC', exact: true };
	return { cron: local, timezone: zone, exact: false };
}

function dayMatches(fields: CronFields, day: number, weekday: number): boolean {
	const byDay = fields.days.includes(day);
	const byWeekday = fields.weekdays.includes(weekday);
	if (fields.dayAny && fields.weekdayAny) return true;
	if (fields.dayAny) return byWeekday;
	if (fields.weekdayAny) return byDay;
	return byDay || byWeekday;
}

/**
 * The next `count` times the schedule fires after `from`, read in `timezone` as the
 * server's queue reads it. Null when the cron uses syntax this reader does not know;
 * fewer than `count` when it fires that rarely within four years (a 30th of February).
 */
export function nextScheduleRuns(cron: string, timezone: string | undefined, from: Date | number, count: number): Date[] | null {
	const fields = parseCron(cron);
	if (!fields) return null;
	const zone = timezone && isTimeZone(timezone) ? timezone : 'UTC';
	const start = typeof from === 'number' ? from : from.getTime();
	const today = wallTime(zone, start);
	const out: Date[] = [];
	for (let offset = 0; offset <= 4 * 366 && out.length < count; offset++) {
		const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
		const month = date.getUTCMonth() + 1;
		const day = date.getUTCDate();
		if (!fields.months.includes(month) || !dayMatches(fields, day, date.getUTCDay())) continue;
		for (const hour of fields.hours) {
			for (const minute of fields.minutes) {
				const at = instantOf(zone, { year: date.getUTCFullYear(), month, day, hour, minute });
				if (at > start) out.push(new Date(at));
				if (out.length >= count) return out;
			}
		}
	}
	return out;
}
