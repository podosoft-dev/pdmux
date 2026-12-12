/**
 * Compact date formats in the site's timezone, for places the shared `formatDateTime` is too long.
 *
 * ⚠ ONE SOURCE FOR THE ZONE: `site.value.timezone`, the same value `formatDateTime` reads. A format
 * built here and one built there then agree on which wall clock an instant falls on. A missing or
 * invalid zone falls back to the runtime's, as `formatDateTimeIn` does.
 */
import { site } from "./site.svelte.js";

export function siteTimeZone(): string | undefined {
  const zone = site.value.timezone;
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

export function siteDateFormat(locale: string, options: Intl.DateTimeFormatOptions, timeZone: string | undefined = siteTimeZone()): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone });
}
