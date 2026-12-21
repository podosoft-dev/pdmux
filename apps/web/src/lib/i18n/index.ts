import { page } from "$app/state";
import { site } from "#lib/site.svelte.js";
import { resolveLocale, type Locale, type Messages } from "./messages";
import { choosePlurals } from "./plural";

export type I18nContext = { readonly t: Messages; readonly locale: Locale };

interface I18nPageData {
  locale?: string;
  messages?: Messages;
}

function data(): I18nPageData {
  return page.data as I18nPageData;
}

export function getI18n(): I18nContext {
  return {
    get t() {
      const messages = data().messages;
      if (!messages) throw new Error("Locale messages were not loaded by the root layout");
      return messages;
    },
    get locale() {
      return resolveLocale(data().locale);
    },
  };
}

/**
 * Fills a message: `{name}` with a value, and a count in ICU's plural form, such as
 * `{count, plural, =1 {# team} other {# teams}}`, with the text for that number. `#` is
 * the number. A text can be for one number (`=1`) or for a plural category of the
 * language (`one`, `few`, `many`); `other` is for the rest.
 */
export function fmt(template: string, values: Record<string, string | number>): string {
  return choosePlurals(template, values, () => resolveLocale(data().locale)).replace(
    /\{(\w+)\}/g,
    (match, key: string) => (key in values ? String(values[key]) : match),
  );
}

/**
 * A date and time in the app's language and the site's timezone.
 *
 * ⚠ Never the browser's language: `toLocaleString(undefined)` followed the browser, so a
 * Korean screen in an English browser printed "12/12/2026, 6:53:53 PM", and the server
 * (its own default) and the browser could format the same value differently, which
 * changed the text at hydration. The active app locale is the same on both sides.
 */
export function formatDateTime(value: string | Date, options?: { short?: boolean }): string {
  return formatDateTimeIn(value, resolveLocale(data().locale), site.value.timezone, options);
}

/** `formatDateTime` with the locale and timezone given: pure, for tests and non-page code. */
export function formatDateTimeIn(
  value: string | Date,
  locale: Locale,
  timeZone: string | null | undefined,
  options?: { short?: boolean },
): string {
  const date = new Date(value);
  // `short`: the date and the time without seconds, for a value repeated in a phone row.
  const style: Intl.DateTimeFormatOptions = options?.short ? { dateStyle: "short", timeStyle: "short" } : {};
  if (timeZone) {
    try {
      return date.toLocaleString(locale, { ...style, timeZone });
    } catch {
      // Fall through to the runtime timezone when an administrator entered an invalid value.
    }
  }
  return date.toLocaleString(locale, style);
}
