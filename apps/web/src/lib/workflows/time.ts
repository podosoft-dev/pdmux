/**
 * Workflow times as a person reads them: in the site's time zone (the one every other date in the
 * app uses), in the app's language, never labelled UTC.
 *
 * ⚠ THE SERVER RENDERS IN ITS OWN ZONE FIRST. A time in server-rendered markup is the
 * server's wall clock until hydration writes the browser's over it; nothing here may
 * be used to decide anything, only to print.
 */
import { storeSchedule, type ScheduleShape } from "@pdmux/core";
import { formatDateTimeIn } from "#lib/i18n/index.js";
import { siteDateFormat, siteTimeZone } from "#lib/site-time.js";

/** The browser's IANA zone (`Asia/Seoul`), or UTC where the runtime will not say. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function format(value: string | number | Date, locale: string, options: Intl.DateTimeFormatOptions, timeZone = siteTimeZone()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return siteDateFormat(locale, options, timeZone).format(date);
  } catch {
    return date.toISOString();
  }
}

/** A date and time: a run started, an approval expires. */
export function formatFlowDateTime(value: string | number | Date, locale: string, timeZone: string | null | undefined = siteTimeZone()): string {
  // The shared helper, so a run's time and the same instant on a host page read the same.
  if (Number.isNaN(new Date(value).getTime())) return "";
  return formatDateTimeIn(new Date(value), locale, timeZone);
}

/**
 * A time of day to the second, for a run's timeline: 24 hours in every language, as the output beside it has its times.
 * `h23`, not `hour12: false`, which some engines write midnight as 24 with.
 */
export function formatFlowClock(value: string | number | Date, locale: string): string {
  return format(value, locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

/** Whether two instants are of one day, as the dates beside them are read. */
export function sameFlowDay(one: string, other: string, locale: string): boolean {
  const day: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
  return format(one, locale, day) === format(other, locale, day);
}

/** A schedule's next run: the weekday matters more than the year. */
export function formatFlowWhen(value: string | number | Date, locale: string): string {
  return format(value, locale, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** A schedule trigger's config for a shape made in the browser's zone: UTC when exact. */
export function storedScheduleConfig(shape: ScheduleShape): { cron: string; timezone: string } {
  const stored = storeSchedule(shape, browserTimeZone());
  return { cron: stored.cron, timezone: stored.timezone };
}
