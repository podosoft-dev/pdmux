<script lang="ts">
  /**
   * The shell's language button. It draws PodoKit's `language-switch.svelte` (managed, used by
   * the sign-in, admin and maintenance pages) and differs in one thing: where the choice goes is
   * decided by `languageStore`, the same as the settings window's General tab. The managed one
   * always asks the account, which the desktop app's local workspace does not have.
   * The test ids let the desktop smoke choose a language without matching translated text.
   */
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Languages } from "@lucide/svelte";
  import { page } from "$app/state";
  import { invalidateAll } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import { getI18n } from "#lib/i18n/index.js";
  import { LOCALES, localeNames, type Locale } from "#lib/i18n/messages.js";
  import { writeLocaleCookie } from "#lib/i18n/locale-cookie.js";
  import { chooseLanguage, languageContext } from "#lib/settings/choose-language.js";

  const i18n = getI18n();

  async function change(locale: Locale): Promise<void> {
    const saved = await chooseLanguage(locale, {
      ...languageContext(page.data),
      saveToAccount: (value) => api.put("/account/locale", { locale: value }),
      writeCookie: writeLocaleCookie,
    });
    if (!saved) {
      toast.error(i18n.t.language.saveFailed);
      return;
    }
    await invalidateAll();
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={i18n.t.language.label} data-testid="shell-language">
        <GlobeIcon class="size-4" />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end">
    {#each LOCALES as locale (locale)}
      <DropdownMenu.Item onSelect={() => change(locale)} class={i18n.locale === locale ? "font-medium" : ""} data-shell-language={locale}>
        <PopupIcon icon={Languages} /> {localeNames[locale]}
      </DropdownMenu.Item>
    {/each}
  </DropdownMenu.Content>
</DropdownMenu.Root>
