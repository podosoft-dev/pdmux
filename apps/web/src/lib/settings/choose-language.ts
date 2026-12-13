/**
 * What choosing a language does, in the order that keeps the two places it lives in step.
 *
 * Signed in, the language is the account's (PodoKit's `PUT /account/locale`): the server
 * renders every page after a sign-in in it, on any device, and notifications to this
 * person use it. So the account is written first, and when that fails nothing changes —
 * a cookie alone would last only until the server applied the account's language again
 * on the next page. Signed out, the cookie is all there is.
 */
export interface LanguageContext {
  signedIn: boolean;
  /** The desktop app's own local workspace (`desktopStatus.local`), not a server it opened. */
  localDesktop: boolean;
}

export interface LanguageChoice extends LanguageContext {
  saveToAccount(locale: string): Promise<unknown>;
  writeCookie(locale: string): void;
}

/**
 * Which store a chosen language goes to. The one place that decides it: every control that
 * changes the language (the settings window's General tab, the shell's language button) asks
 * here.
 *
 * ⚠ The desktop app's local workspace has no accounts API, so `PUT /account/locale` answers
 * 404 there. From v0.18.0 to v0.20.0 both controls asked the account anyway and the language
 * never changed in the desktop app. Its language is the browser cookie. The shared appearance
 * record does not carry it yet: in a fresh profile `GET /api/desktop/appearance` answers an empty
 * body, `appearance-sync.svelte` stops on it, and no record is ever written.
 */
export function languageStore(context: LanguageContext): "account" | "browser" {
  return context.signedIn && !context.localDesktop ? "account" : "browser";
}

/** False when the account could not be updated; nothing was changed then. */
export async function chooseLanguage(locale: string, choice: LanguageChoice): Promise<boolean> {
  if (languageStore(choice) === "account") {
    try {
      await choice.saveToAccount(locale);
    } catch {
      return false;
    }
  }
  choice.writeCookie(locale);
  return true;
}

/** The context of the page the control is on: its signed-in user and the desktop status the shell loads. */
export function languageContext(data: unknown): LanguageContext {
  const page = (data ?? {}) as { user?: unknown; desktopStatus?: { local?: boolean } };
  return { signedIn: Boolean(page.user), localDesktop: page.desktopStatus?.local === true };
}
