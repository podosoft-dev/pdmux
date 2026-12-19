import { untrack } from "svelte";
import { getI18n } from "#lib/i18n/index.js";

/**
 * Calls `reread` when the person changes the app's language, which loads no page again: pdmux's own
 * notices come from the server in one language. Called while a component is made.
 */
export function rereadInLanguage(reread: () => void): void {
  const i18n = getI18n();
  let read = i18n.locale;
  $effect(() => {
    if (i18n.locale === read) return;
    read = i18n.locale;
    untrack(reread);
  });
}
