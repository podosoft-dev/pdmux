/**
 * What choosing a language does, in the order that keeps the two places it lives in step.
 *
 * Signed in, the language is the account's (PodoKit's `PUT /account/locale`): the server
 * renders every page after a sign-in in it, on any device, and notifications to this
 * person use it. So the account is written first, and when that fails nothing changes —
 * a cookie alone would last only until the server applied the account's language again
 * on the next page. Signed out, the cookie is all there is.
 */
export interface LanguageChoice {
  signedIn: boolean;
  saveToAccount(locale: string): Promise<unknown>;
  writeCookie(locale: string): void;
}

/** False when the account could not be updated; nothing was changed then. */
export async function chooseLanguage(locale: string, choice: LanguageChoice): Promise<boolean> {
  if (choice.signedIn) {
    try {
      await choice.saveToAccount(locale);
    } catch {
      return false;
    }
  }
  choice.writeCookie(locale);
  return true;
}
