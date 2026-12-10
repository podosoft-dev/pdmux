/**
 * A schedule as a sentence, in the app's language: "Weekdays at 9:00 AM",
 * "Every Mon, Wed at 6:30 PM" (`workflows.schedule.*` in the catalogues). The
 * logic (shapes, zones, next runs) is `@pdmux/core`'s;
 * this is only wording.
 */
import { parseCron, shapeOfFields, viewSchedule, type CronFields, type ScheduleShape, type ScheduleView } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { browserTimeZone } from "./time";

type Copy = Messages["workflows"]["schedule"];

/** A wall-clock time with no date and no zone: the shape already holds both. */
export function clockText(hour: number, minute: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, hour, minute));
}

/** Cron's day numbers (0 is Sunday) as the language's short weekday names. */
export function weekdayText(day: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2023, 0, 1 + (day % 7)));
}

function monthText(month: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(Date.UTC(2023, month - 1, 1));
}

function list(values: readonly string[], copy: Copy): string {
  return values.join(copy.listSeparator);
}

export function describeShape(shape: ScheduleShape, copy: Copy, locale: string): string {
  switch (shape.kind) {
    case "minutes":
      if (shape.every === 1) return copy.sentence.everyMinute;
      return shape.start === 0 ? fmt(copy.sentence.minutes, { count: shape.every }) : fmt(copy.sentence.minutesFrom, { count: shape.every, minute: shape.start });
    case "hours":
      if (shape.every === 1) return fmt(copy.sentence.hourly, { minute: String(shape.minute).padStart(2, "0") });
      return fmt(copy.sentence.hours, { count: shape.every, time: clockText(shape.start, shape.minute, locale) });
    case "daily":
      return fmt(copy.sentence.daily, { time: clockText(shape.hour, shape.minute, locale) });
    case "weekdays":
      return fmt(copy.sentence.weekdays, { time: clockText(shape.hour, shape.minute, locale) });
    case "weekly":
      return fmt(copy.sentence.weekly, { days: list(shape.days.map((day) => weekdayText(day, locale)), copy), time: clockText(shape.hour, shape.minute, locale) });
    case "monthly":
      return fmt(copy.sentence.monthly, { day: shape.day, time: clockText(shape.hour, shape.minute, locale) });
  }
}

/** Any readable cron, field by field, for what the builder cannot draw. */
export function describeFields(fields: CronFields, copy: Copy, locale: string): string {
  const shape = shapeOfFields(fields);
  if (shape) return describeShape(shape, copy, locale);
  const pairs = fields.hours.length * fields.minutes.length;
  const minutes = list(fields.minutes.map(String), copy);
  let times: string;
  if (pairs <= 6) times = list(fields.hours.flatMap((hour) => fields.minutes.map((minute) => clockText(hour, minute, locale))), copy);
  else if (fields.hours.length === 24) times = fmt(copy.sentence.everyHourAt, { minutes });
  else times = fmt(copy.sentence.hoursAndMinutes, { hours: list(fields.hours.map(String), copy), minutes });
  const weekdays = list(fields.weekdays.map((day) => weekdayText(day, locale)), copy);
  const days = list(fields.days.map(String), copy);
  let when: string;
  if (fields.dayAny && fields.weekdayAny) when = copy.sentence.everyDay;
  else if (fields.dayAny) when = weekdays;
  else if (fields.weekdayAny) when = fmt(copy.sentence.daysOfMonth, { days });
  else when = fmt(copy.sentence.daysOrWeekdays, { days, weekdays });
  const sentence = fmt(copy.sentence.generic, { when, times });
  if (fields.months.length === 12) return sentence;
  return fmt(copy.sentence.inMonths, { sentence, months: list(fields.months.map((month) => monthText(month, locale)), copy) });
}

/** A stored schedule's sentence in the browser's zone, or the cron where it cannot be read. */
export function describeView(view: ScheduleView, copy: Copy, locale: string): string {
  if (!view.fields) return fmt(copy.sentence.unreadable, { cron: view.cron });
  return describeFields(view.fields, copy, locale);
}

/** A stored trigger's sentence for a node card: nothing about cron or zones. */
export function scheduleSummary(config: Record<string, unknown>, copy: Copy, locale: string): string {
  if (typeof config.cron !== "string" || config.cron.trim() === "") return "";
  const timezone = typeof config.timezone === "string" ? config.timezone : undefined;
  if (!parseCron(config.cron)) return fmt(copy.sentence.unreadable, { cron: config.cron });
  const view = viewSchedule(config.cron, timezone, browserTimeZone());
  const sentence = describeView(view, copy, locale);
  // A schedule kept in another zone says which; one shown in the browser's zone never does.
  return view.inViewZone ? sentence : fmt(copy.sentence.inZone, { sentence, zone: view.zone });
}
