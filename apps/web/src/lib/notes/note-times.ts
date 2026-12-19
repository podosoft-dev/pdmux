import { siteDateFormat } from "#lib/site-time.js";

/** The clock, the day and the day's heading of a note, all in the site's timezone. */
export interface NoteTimes {
  clock(at: string): string;
  /** The same for two moments of one day, and for no others. */
  day(at: string): string;
  /** "December 18", for a moment on another day than the note's. */
  date(at: string): string;
  heading(at: string): string;
  full(at: string): string;
}

export function noteTimes(locale: string): NoteTimes {
  const format = (options: Intl.DateTimeFormatOptions, words = locale): ((at: string) => string) => {
    const formatter = siteDateFormat(words, options);
    return (at) => formatter.format(new Date(at));
  };
  return {
    clock: format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    day: format({ year: "numeric", month: "2-digit", day: "2-digit" }, "en-CA"),
    date: format({ month: "long", day: "numeric" }),
    heading: format({ month: "long", day: "numeric", weekday: "long" }),
    full: format({ dateStyle: "long", timeStyle: "short" }),
  };
}
