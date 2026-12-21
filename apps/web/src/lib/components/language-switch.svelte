<script lang="ts">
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

  const i18n = getI18n();

  async function change(locale: Locale): Promise<void> {
    // Signed in, the choice is the account's preferred language, which pages
    // render in and notifications use; the cookie covers signed-out pages.
    if ((page.data as { user?: unknown }).user) {
      try {
        await api.put("/account/locale", { locale });
      } catch {
        toast.error(i18n.t.language.saveFailed);
        return;
      }
    }
    writeLocaleCookie(locale);
    await invalidateAll();
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={i18n.t.language.label}>
        <GlobeIcon class="size-4" />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end">
    {#each LOCALES as locale (locale)}
      <DropdownMenu.Item onSelect={() => change(locale)} class={i18n.locale === locale ? "font-medium" : ""}>
        <PopupIcon icon={Languages} /> {localeNames[locale]}
      </DropdownMenu.Item>
    {/each}
  </DropdownMenu.Content>
</DropdownMenu.Root>
