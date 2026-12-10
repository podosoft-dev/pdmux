const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/**
 * Write the `locale` cookie that hooks.server.ts reads; null removes it so the
 * site default applies. Signed in, the server moves it to the account's
 * preferred language on the next page.
 */
export function writeLocaleCookie(locale: string | null): void {
  const secure = location.protocol === "https:" ? ";secure" : "";
  document.cookie = locale
    ? `locale=${encodeURIComponent(locale)};path=/;max-age=${ONE_YEAR_SECONDS};samesite=lax${secure}`
    : `locale=;path=/;max-age=0;samesite=lax${secure}`;
}
