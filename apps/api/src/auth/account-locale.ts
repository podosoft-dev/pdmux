import { AppException } from "@podosoft/podokit-contracts";

// A person's preferred language, a `locale` column on the Better Auth user
// (null follows the site default). The web app offers only the locales it has
// catalogs for and ignores a stored value it does not know, so the API checks the
// shape of the tag, as it does for the site `locale` setting.

const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
export const LOCALE_MAX_LENGTH = 35;

/** The canonical tag for `value`, null for null or an empty string; throws 400 otherwise. */
export function normalizeUserLocale(value: unknown): string | null {
  if (value === null || value === "") return null;
  const invalid = (): never => {
    throw new AppException("VALIDATION_ERROR", "locale must be a BCP 47 language tag or null", 400);
  };
  if (typeof value !== "string" || value.length > LOCALE_MAX_LENGTH || !LOCALE_TAG.test(value)) return invalid();
  try {
    return Intl.getCanonicalLocales(value)[0] ?? invalid();
  } catch {
    return invalid();
  }
}

/** The stored preference of a session user, or null. */
export function userLocale(user: unknown): string | null {
  const value = (user as { locale?: unknown } | null)?.locale;
  return typeof value === "string" && value ? value : null;
}
