<script lang="ts">
  import { page } from "$app/state";
  import { invalidateAll } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import { setMode, userPrefersMode } from "mode-watcher";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { LOCALES, localeNames } from "#lib/i18n/messages.js";
  import { writeLocaleCookie } from "#lib/i18n/locale-cookie.js";
  import { chooseLanguage, languageContext } from "./choose-language.js";

  /**
   * The language and the theme apply as they are picked (contract §6 rule 4): they change what
   * is on screen at once, so a draft that waits for Save only made the person look for a button.
   * The tab therefore has no Save; the window's footer says changes apply at once.
   */
  const i18n = getI18n();
  let locale = $state(i18n.locale);
  let mode = $state(userPrefersMode.current ?? "system");
  let busy = $state(false);

  async function pickLanguage(next: string): Promise<void> {
    const previous = locale;
    if (next === previous || busy) return;
    locale = next as typeof locale;
    busy = true;
    try {
      // The header's language switch does the same: see `chooseLanguage`.
      const saved = await chooseLanguage(locale, {
        ...languageContext(page.data),
        saveToAccount: (value) => api.put("/account/locale", { locale: value }),
        writeCookie: writeLocaleCookie,
      });
      if (!saved) {
        locale = previous;
        toast.error(i18n.t.language.saveFailed);
        return;
      }
      await invalidateAll();
    } finally {
      busy = false;
    }
  }

  function pickTheme(next: string): void {
    if (!["light", "dark", "system"].includes(next)) return;
    mode = next as typeof mode;
    setMode(mode);
  }
</script>

<div class="grid gap-4 p-4 sm:p-6" data-testid="desktop-general-settings">
  <!-- No card title: the window's head already names the tab. -->
  <Card.Root><Card.Content class="grid gap-5">
    <div class="grid gap-2"><Label for="settings-language">{i18n.t.language.label}</Label><Select.Root type="single" value={locale} onValueChange={(value) => void pickLanguage(value)} disabled={busy}><Select.Trigger id="settings-language" class="tap-target w-full" data-testid="settings-language">{localeNames[locale]}</Select.Trigger><Select.Content>{#each LOCALES as language}<Select.Item value={language}>{localeNames[language]}</Select.Item>{/each}</Select.Content></Select.Root></div>
    <div class="grid gap-2"><Label for="settings-theme">{i18n.t.desktop.preferences.appTheme}</Label><Select.Root type="single" value={mode} onValueChange={pickTheme}><Select.Trigger id="settings-theme" class="tap-target w-full" data-testid="settings-theme">{i18n.t.theme[mode]}</Select.Trigger><Select.Content>{#each ["light", "dark", "system"] as theme}<Select.Item value={theme}>{i18n.t.theme[theme as "light" | "dark" | "system"]}</Select.Item>{/each}</Select.Content></Select.Root></div>
  </Card.Content></Card.Root>
</div>
